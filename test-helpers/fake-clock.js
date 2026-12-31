// Deterministic virtual time for quick-check tests.
export function fakeClock() {
  let time = 1000000;
  let seq = 0;
  const timers = new Map();
  const clock = {
    now: () => time,
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: time + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    sleep(ms) { return new Promise((resolve) => clock.setTimeout(resolve, ms)); },
    pending: () => timers.size,
    async run(fn) {
      let done = false, value, failure;
      Promise.resolve().then(() => fn(clock)).then(
        (v) => { done = true; value = v; },
        (e) => { done = true; failure = e; },
      );
      for (;;) {
        await new Promise((resolve) => setImmediate(resolve));
        if (done) break;
        if (!timers.size) {
          await new Promise((resolve) => setImmediate(resolve));
          if (done) break;
          if (!timers.size) throw new Error("Virtual clock stalled");
        }
        const [id, t] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        timers.delete(id);
        time = Math.max(time, t.at);
        t.fn();
      }
      if (failure) throw failure;
      return value;
    },
  };
  return clock;
}
