// Network guard for local runs. The core already rejects localhost, private IP
// literals and internal host names. Locally we also resolve the host name and
// refuse to connect when any resolved address is private, loopback or reserved,
// so a public-looking name cannot point the checker at an internal service.

import dns from "node:dns";
import { isPrivateIPv4, isPrivateIPv6 } from "./check.js";

export function isPrivateAddress(address, family) {
  const a = String(address || "").toLowerCase();
  if (family === 6 || a.includes(":")) return isPrivateIPv6(a);
  const p = a.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return isPrivateIPv4(p);
}

// 198.18.0.0/15 is reserved for network-device benchmarking. Some DNS proxies
// hand out addresses from it as stand-ins for public hosts. Such an answer says
// nothing about the real address, so it is re-checked over DNS-over-HTTPS.
export function isBenchmarkAddress(address) {
  const p = String(address || "").split(".").map(Number);
  return p.length === 4 && p[0] === 198 && (p[1] === 18 || p[1] === 19);
}

async function dohLookup(host, fetchImpl) {
  const out = [];
  for (const type of ["A", "AAAA"]) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3000);
    try {
      const res = await fetchImpl("https://cloudflare-dns.com/dns-query?name=" + encodeURIComponent(host) + "&type=" + type, {
        headers: { accept: "application/dns-json" },
        signal: ctl.signal,
      });
      if (!res.ok) return null;
      const j = await res.json();
      for (const a of j.Answer || []) {
        if (a.type === 1) out.push({ address: a.data, family: 4 });
        if (a.type === 28) out.push({ address: a.data, family: 6 });
      }
    } catch { return null; } finally { clearTimeout(t); }
  }
  return out;
}

// Returns a fetch implementation that checks DNS before every request.
// lookup defaults to dns.promises.lookup and can be replaced in tests.
export function guardedFetch(
  baseFetch = fetch,
  lookup = (h) => dns.promises.lookup(h, { all: true, verbatim: true }),
  publicLookup = (h) => dohLookup(h, baseFetch),
) {
  const cache = new Map();
  const guarded = async function guarded(url, init, onDispatch) {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    if (!cache.has(host)) {
      cache.set(host, (async () => {
        let addrs;
        try { addrs = await lookup(host); } catch { return { ok: false, reason: "dns" }; }
        if (!Array.isArray(addrs) || addrs.length === 0) return { ok: false, reason: "dns" };
        if (addrs.every((a) => isBenchmarkAddress(a.address))) {
          const real = await publicLookup(host);
          if (!real || real.length === 0) return { ok: false, reason: "private" };
          addrs = real;
        }
        for (const a of addrs) {
          if (isPrivateAddress(a.address, a.family) || isBenchmarkAddress(a.address)) return { ok: false, reason: "private" };
        }
        return { ok: true };
      })());
    }
    const verdict = await cache.get(host);
    if (!verdict.ok) {
      const err = new Error(verdict.reason === "private" ? "Host resolves to a private or internal address." : "Host name could not be resolved.");
      err.code = verdict.reason === "private" ? "EBLOCKEDPRIVATE" : "ENOTFOUND";
      throw err;
    }
    // DNS may finish after the request timed out; do not send a late request.
    if (init && init.signal && init.signal.aborted) {
      const err = new Error("The request was aborted.");
      err.name = "AbortError";
      throw err;
    }
    if (onDispatch) onDispatch();
    return baseFetch(url, init);
  };
  guarded.reportsDispatch = true;
  return guarded;
}
