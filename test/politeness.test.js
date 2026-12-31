import { test } from "node:test";
import assert from "node:assert/strict";
import { runQuickCheck, REQUEST_GAP_MS, TOTAL_BUDGET_MS, SITEMAP_SAMPLE_LIMIT } from "../src/check.js";
import { fakeClock } from "../test-helpers/fake-clock.js";
import { formatTable, main } from "../bin/cli.js";
import { summaryMarkdown, runAction } from "../bin/action.js";
import { guardedFetch } from "../src/guard.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const origin = "https://site.example";
const urls = (n) => Array.from({ length: n }, (_, i) => origin + "/p" + (i + 1));
const xml = (list) => "<urlset>" + list.map((u) => "<url><loc>" + u + "</loc></url>").join("") + "</urlset>";

function site(clock, options = {}) {
  const log = [];
  let active = 0, maxActive = 0;
  const routes = {
    "/robots.txt": () => new Response(options.robots ?? "User-agent: *\nAllow: /\n"),
    "/": () => new Response("<html><head><title>Site</title></head></html>"),
    "/sitemap.xml": () => new Response(xml(urls(options.count ?? 10))),
    ...(options.routes || {}),
  };
  const redirect = (to) => new Response(null, { status: 301, headers: { location: to } });
  const fetch = async (url, init) => {
    const u = new URL(url);
    assert.equal(init.redirect, "manual");
    const entry = { path: u.pathname, start: clock.now(), end: null };
    log.push(entry);
    active++;
    maxActive = Math.max(maxActive, active);
    const delay = options.delay ? options.delay(u.pathname) : 20;
    try {
      if (delay === Infinity && options.ignoreAbort) return await new Promise(() => {});
      await new Promise((resolve, reject) => {
        const finish = () => { init.signal.removeEventListener("abort", abort); resolve(); };
        const id = delay === Infinity ? null : clock.setTimeout(finish, delay);
        function abort() {
          if (id !== null) clock.clearTimeout(id);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }
        init.signal.addEventListener("abort", abort, { once: true });
      });
      if (routes[u.pathname]) return routes[u.pathname](redirect);
      return new Response("ok", { status: 200 });
    } finally {
      active--;
      entry.end = clock.now();
    }
  };
  return { fetch, log, stats: () => ({ active, maxActive }) };
}

function assertPolite(log) {
  assert.ok(log.length > 0);
  for (let i = 1; i < log.length; i++) {
    assert.notEqual(log[i - 1].end, null);
    assert.ok(log[i].start >= log[i - 1].end, "requests overlapped");
    assert.ok(log[i].start - log[i - 1].start >= 550, "requests started less than 550 ms apart");
  }
  for (let i = 2; i < log.length; i++) assert.ok(log[i].start - log[i - 2].start >= 1000);
}
const sitemap = (r) => r.checks.find((c) => c.id === "sitemap");

test("politeness: robots, page, fallback sitemaps, child sitemap, redirects and probes are sequential", async () => {
  const clock = fakeClock();
  const s = site(clock, {
    robots: "User-agent: *\nAllow: /\nSitemap: https://site.example/missing.xml\n",
    routes: {
      "/robots.txt": (redirect) => redirect("https://site.example/robots-final.txt"),
      "/robots-final.txt": () => new Response("User-agent: *\nAllow: /\nSitemap: https://site.example/missing.xml\n"),
      "/missing.xml": () => new Response("missing", { status: 404 }),
      "/": (redirect) => redirect("http://site.example/landing"),
      "/landing": () => new Response("<html><head><title>Site</title></head></html>"),
      "/sitemap.xml": (redirect) => redirect("/index.xml"),
      "/index.xml": () => new Response("<sitemapindex><sitemap><loc>https://site.example/child.xml</loc></sitemap></sitemapindex>"),
      "/child.xml": (redirect) => redirect("/child-final.xml"),
      "/child-final.xml": () => new Response(xml(urls(10))),
      "/p1": (redirect) => redirect("/p1-final"),
    },
  });
  const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock, diagnostics: true }));
  assert.equal(REQUEST_GAP_MS, 550);
  assert.equal(s.stats().maxActive, 1);
  assert.equal(s.stats().active, 0);
  assertPolite(s.log);
  assert.deepEqual(s.log.map((l) => l.path), [
    "/robots.txt", "/robots-final.txt", "/", "/landing", "/missing.xml",
    "/sitemap.xml", "/index.xml", "/child.xml", "/child-final.xml", "/p1", "/p2", "/p3", "/p4",
  ]);
  assert.equal(r.requestTrace.length, s.log.length);
  assert.equal(clock.pending(), 0);
});

test("politeness: slow responses finish before the next request starts", async () => {
  const clock = fakeClock();
  const s = site(clock, { delay: () => 900 });
  const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock }));
  assertPolite(s.log);
  assert.equal(s.stats().maxActive, 1);
  assert.equal(r.sitemapSample.checked, 4);
  assert.equal(r.requestTrace, undefined);
});

test("budget: hanging discovery and probes stop within the budget", async () => {
  for (const ignoreAbort of [false, true]) {
    const clock = fakeClock();
    const s = site(clock, { ignoreAbort, delay: () => Infinity });
    const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock }));
    assert.ok(r.elapsedMs <= 19100, "elapsed " + r.elapsedMs);
    assert.ok(r.elapsedMs < TOTAL_BUDGET_MS);
    assertPolite(s.log);
    if (ignoreAbort) assert.equal(s.log.length, 1);
    else assert.equal(clock.pending(), 0);
  }
});

test("budget: slow sitemap probes stop when another request and its gap cannot fit", async () => {
  const clock = fakeClock();
  const s = site(clock, {
    delay: (p) => p.startsWith("/p") ? (p === "/p1" ? 3000 : p === "/p2" ? 3200 : 10) : p === "/robots.txt" ? 1000 : 100,
  });
  const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock, budgetMs: 9000 }));
  assertPolite(s.log);
  assert.equal(sitemap(r).status, "problem");
  assert.equal(r.sitemapSample.checked, 2);
  assert.equal(r.sitemapSample.stoppedForTime, true);
  assert.match(sitemap(r).evidence, /Checked 2 of 10 sitemap URLs\./);
  assert.match(sitemap(r).evidence, /Stopped early because of the time limit/);
  assert.ok(r.elapsedMs <= 8000);
  assert.equal(clock.pending(), 0);
});

test("budget: per-request timeout stops at the remaining budget", async () => {
  const clock = fakeClock();
  const s = site(clock, { delay: (p) => p.startsWith("/p") ? Infinity : 700 });
  const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock, budgetMs: 9000, diagnostics: true }));
  assertPolite(s.log);
  assert.ok(r.elapsedMs <= 8000, "elapsed " + r.elapsedMs);
  assert.ok(r.requestTrace.every((t) => t.endMs - t.startMs <= 3500));
  assert.equal(r.sitemapSample.stoppedForTime, true);
  assert.equal(clock.pending(), 0);
});

test("budget: redirect loops are limited by the hop limit and time budget", async () => {
  const clock = fakeClock();
  const s = site(clock, { delay: () => 600, routes: { "/": (redirect) => redirect("/") } });
  const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock }));
  assertPolite(s.log);
  assert.equal(s.log.filter((l) => l.path === "/").length, 7);
  assert.match(r.checks[0].evidence, /More than 6 redirects/);
  assert.ok(r.elapsedMs <= 8000);
});

test("sample wording: reports the actual number checked out of all sitemap URLs", async () => {
  for (const [count, expected] of [[10, 4], [4, 4], [2, 2], [1, 1]]) {
    const clock = fakeClock();
    const s = site(clock, { count });
    const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock }));
    assert.equal(SITEMAP_SAMPLE_LIMIT, 4);
    assert.equal(s.log.filter((l) => l.path.startsWith("/p")).length, expected);
    assert.equal(sitemap(r).status, "pass", sitemap(r).evidence);
    const wording = "Checked " + expected + " of " + count + " sitemap URLs.";
    assert.ok(sitemap(r).evidence.includes(wording));
    assert.ok(formatTable(r, false).split("\n").includes(wording));
    assert.ok(summaryMarkdown(r).split("\n").includes(wording));
  }
});

test("sample wording: robots-blocked, invalid and other-host URLs are not counted as checked", async () => {
  const clock = fakeClock();
  const s = site(clock, {
    robots: "User-agent: *\nDisallow: /p1\n",
    routes: {
      "/sitemap.xml": () => new Response(xml(["https://other.example/x", "http://127.0.0.1/", ...urls(5)])),
      "/p2": () => new Response("gone", { status: 404 }),
    },
  });
  const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock }));
  assertPolite(s.log);
  assert.equal(r.sitemapSample.checked, 3);
  assert.match(sitemap(r).evidence, /Checked 3 of 7 sitemap URLs\./);
  assert.match(sitemap(r).evidence, /2 of 3 checked URLs returned HTTP 200/);
  assert.match(sitemap(r).evidence, /\/p1 → disallowed by robots/);
});

test("default sample checks 4 of 84 sitemap URLs in CLI and Action output", async () => {
  const clock = fakeClock();
  const s = site(clock, { count: 84 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iqc-polite-"));
  const sum = path.join(dir, "summary.md");
  const output = path.join(dir, "output.txt");
  const logs = [];
  const originalLog = console.log;
  try {
    console.log = (...args) => logs.push(args.join(" "));
    await clock.run(() => runAction({ IQC_URL: origin + "/", IQC_FAIL_ON_PROBLEM: "false", GITHUB_STEP_SUMMARY: sum, GITHUB_OUTPUT: output }, s.fetch, clock));
  } finally {
    console.log = originalLog;
  }
  try {
    assert.deepEqual(s.log.filter((l) => l.path.startsWith("/p")).map((l) => l.path), ["/p1", "/p2", "/p3", "/p4"]);
    assert.equal(s.stats().maxActive, 1);
    assertPolite(s.log);
    assert.ok(fs.readFileSync(sum, "utf8").includes("Checked 4 of 84 sitemap URLs."));
    assert.ok(logs.some((l) => l.includes("Checked 4 of 84 sitemap URLs.")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DNS guard: spacing starts when the request is actually sent", async () => {
  const clock = fakeClock();
  const s = site(clock, { count: 5 });
  const lookup = async () => {
    await clock.sleep(400);
    return [{ address: "8.8.8.8", family: 4 }];
  };
  await clock.run(() => runQuickCheck(origin + "/", { fetch: guardedFetch(s.fetch, lookup), clock }));
  assert.equal(s.log[0].start - 1000000, 400);
  assert.equal(s.log.length, 7);
  assert.equal(s.stats().maxActive, 1);
  assertPolite(s.log);
});

test("DNS guard: does not send a request if DNS finishes after a timeout", async () => {
  const clock = fakeClock();
  let release;
  const calls = [];
  const lookup = () => new Promise((resolve) => { release = () => resolve([{ address: "8.8.8.8", family: 4 }]); });
  const f = guardedFetch(async (url) => { calls.push(url); return new Response("ok"); }, lookup);
  const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: f, clock, budgetMs: 1500 }));
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, []);
  assert.equal(r.checks[0].status, "problem");
  assert.ok(r.elapsedMs < 1500);
});

test("CLI: default run checks 4 sitemap URLs and prints the count", async () => {
  const clock = fakeClock();
  const s = site(clock, { count: 84 });
  let out = "";
  const io = {
    fetch: s.fetch,
    clock,
    stdout: { write: (t) => { out += t; } },
    stderr: { write: (t) => { out += t; } },
  };
  await clock.run(() => main([origin + "/", "--no-color"], io));
  assert.equal(s.log.filter((l) => l.path.startsWith("/p")).length, 4);
  assert.equal(s.stats().maxActive, 1);
  assertPolite(s.log);
  assert.ok(out.split("\n").includes("Checked 4 of 84 sitemap URLs."), out);
});

test("sitemap timeout: exhausted budget does not suggest publishing or adding a sitemap", async () => {
  const cases = [
    { name: "discovery never starts", delay: (p) => p === "/robots.txt" ? 700 : p === "/" ? 700 : 10, budgetMs: 1800 },
    { name: "sitemap never responds", delay: (p) => p === "/sitemap.xml" ? Infinity : 10, budgetMs: 2500 },
    { name: "fallback sitemap never responds", robots: "Sitemap: https://site.example/declared.xml\n", routes: { "/sitemap.xml": () => new Response("missing", { status: 404 }) }, delay: (p) => p === "/declared.xml" ? Infinity : 10, budgetMs: 2500 },
    { name: "fallback is not started", robots: "Sitemap: https://site.example/declared.xml\n", routes: { "/declared.xml": () => new Response("missing", { status: 404 }) }, delay: (p) => p === "/declared.xml" ? 700 : 10, budgetMs: 2200 },
    { name: "redirect times out", routes: { "/sitemap.xml": (redirect) => redirect("/sitemap-final.xml") }, delay: (p) => p === "/sitemap-final.xml" ? Infinity : 10, budgetMs: 2500 },
    { name: "child sitemap times out", routes: { "/sitemap.xml": () => new Response("<sitemapindex><sitemap><loc>https://site.example/child.xml</loc></sitemap></sitemapindex>") }, delay: (p) => p === "/child.xml" ? Infinity : 10, budgetMs: 2800 },
    { name: "individual sitemap request times out", delay: (p) => p === "/sitemap.xml" ? Infinity : 10 },
  ];
  for (const c of cases) {
    const clock = fakeClock();
    const s = site(clock, c);
    const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock, ...(c.budgetMs ? { budgetMs: c.budgetMs } : {}) }));
    const sm = sitemap(r);
    assert.equal(sm.status, "problem", c.name);
    assert.equal(sm.evidence, "Sitemap could not be read within the time limit", c.name);
    assert.doesNotMatch(sm.fix, /publish|add.*sitemap|sitemap.*add/i, c.name);
    assertPolite(s.log);
  }
});

test("sitemap: a missing sitemap still suggests publishing one, and a later fallback can succeed", async () => {
  for (const fallback of [false, true]) {
    const clock = fakeClock();
    const s = site(clock, {
      robots: "Sitemap: https://site.example/declared.xml\n",
      routes: {
        "/declared.xml": () => new Response("missing", { status: 404 }),
        ...(fallback ? {} : { "/sitemap.xml": () => new Response("missing", { status: 404 }) }),
      },
      delay: (p) => fallback && p === "/declared.xml" ? Infinity : 10,
    });
    const r = await clock.run(() => runQuickCheck(origin + "/", { fetch: s.fetch, clock }));
    const sm = sitemap(r);
    if (fallback) {
      assert.equal(sm.status, "pass", sm.evidence);
      assert.match(sm.evidence, /Checked 4 of 10 sitemap URLs\./);
    } else {
      assert.equal(sm.status, "problem");
      assert.match(sm.evidence, /No readable sitemap found/);
      assert.match(sm.fix, /Publish an XML sitemap/);
    }
  }
});
