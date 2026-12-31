import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validateTarget, parseRobots, robotsDecision, parseSitemap, parseHtml, runQuickCheck as actualRunQuickCheck, QUICK_UA,
} from "../src/check.js";
import { mockFetch, goodHtml, goodRoutes } from "../test-helpers/fixtures.js";
import { fakeClock } from "../test-helpers/fake-clock.js";

const runQuickCheck = (url, opts = {}) => {
  const clock = fakeClock();
  return clock.run(() => actualRunQuickCheck(url, { ...opts, clock }));
};

test("user agent is the polite PatchCrawl checker", () => {
  assert.equal(QUICK_UA, "PatchCrawlQuickCheck/1.0 (+https://patchcrawl.withgrokbot.workers.dev)");
});

// ---------- robots ----------
test("robots: googlebot group wins over *, and * rules do not apply to googlebot", () => {
  const p = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nDisallow: /tmp\n");
  assert.equal(robotsDecision(p, "googlebot", "https://a.com/page").allowed, true);
  assert.equal(robotsDecision(p, "googlebot", "https://a.com/tmp/x").allowed, false);
  assert.equal(robotsDecision(p, "bingbot", "https://a.com/page").allowed, false);
});

test("robots: longest match wins, tie goes to Allow, wildcards and $ anchor", () => {
  const p = parseRobots("User-agent: *\nDisallow: /a\nAllow: /a/b\nDisallow: /tie\nAllow: /tie\nDisallow: /*.pdf$\nDisallow: /x/*/y\n");
  const d = (u) => robotsDecision(p, "googlebot", "https://a.com" + u).allowed;
  assert.equal(d("/a/c"), false);
  assert.equal(d("/a/b/c"), true);
  assert.equal(d("/tie"), true);
  assert.equal(d("/doc.pdf"), false);
  assert.equal(d("/doc.pdf?x=1"), true);
  assert.equal(d("/x/abc/y"), false);
  assert.equal(d("/other"), true);
});

test("robots: grouped user-agents, comments, empty Disallow, query strings", () => {
  const p = parseRobots("# c\nUser-agent: googlebot\nUser-agent: bingbot\nDisallow: /g # trailing\n\nUser-agent: *\nDisallow:\nDisallow: /search?\nSitemap: https://a.com/sitemap_index.xml\n");
  assert.equal(robotsDecision(p, "googlebot", "https://a.com/g").allowed, false);
  assert.equal(robotsDecision(p, "googlebot", "https://a.com/search?q=1").allowed, true);
  assert.equal(robotsDecision(p, "other", "https://a.com/search?q=1").allowed, false);
  assert.equal(robotsDecision(p, "other", "https://a.com/g").allowed, true);
  assert.deepEqual(p.sitemaps, ["https://a.com/sitemap_index.xml"]);
});

test("robots: our own checker token uses * group unless named", () => {
  const p = parseRobots("User-agent: *\nDisallow: /nope\n");
  assert.equal(robotsDecision(p, "patchcrawlquickcheck", "https://a.com/nope").allowed, false);
});

// ---------- sitemap ----------
test("sitemap: urlset with namespaces and CDATA", () => {
  const r = parseSitemap('<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://a.com/</loc></url><url><loc><![CDATA[https://a.com/b?x=1&amp;y=2]]></loc></url></urlset>');
  assert.equal(r.ok, true); assert.equal(r.kind, "urlset");
  assert.deepEqual(r.locs, ["https://a.com/", "https://a.com/b?x=1&y=2"]);
});

test("sitemap: sitemapindex and prefixed namespaces", () => {
  const r = parseSitemap('<sm:sitemapindex xmlns:sm="x"><sm:sitemap><sm:loc>https://a.com/s1.xml</sm:loc></sm:sitemap></sm:sitemapindex>');
  assert.equal(r.ok, true); assert.equal(r.kind, "sitemapindex");
  assert.deepEqual(r.locs, ["https://a.com/s1.xml"]);
});

test("sitemap: rejects HTML and truncated XML", () => {
  assert.equal(parseSitemap("<!doctype html><html><body>nope</body></html>").ok, false);
  assert.equal(parseSitemap("<urlset><url><loc>https://a.com/</loc></url>").ok, false);
  assert.equal(parseSitemap("").ok, false);
});

test("html: title, description, robots meta and canonical", () => {
  const p = parseHtml('<html><head><title>Hi &amp; bye</title><meta name="description" content="D"><meta name="robots" content="noindex"><link rel="canonical" href="/x"></head><body></body></html>');
  assert.deepEqual(p.titles, ["Hi & bye"]);
  assert.deepEqual(p.descriptions, ["D"]);
  assert.equal(p.robotsMeta[0].content, "noindex");
  assert.deepEqual(p.canonicals, ["/x"]);
});

// ---------- guards ----------
test("guard: accepts public http(s) URLs and adds https when missing", () => {
  assert.equal(validateTarget("example.com/path").url.href, "https://example.com/path");
  assert.equal(validateTarget("http://www.example.org/").ok, true);
});

test("guard: blocks non-http, localhost, private and internal IP literals", () => {
  for (const bad of ["ftp://example.com", "file:///etc/passwd", "javascript:alert(1)", "http://localhost/", "http://localhost:80/",
    "http://127.0.0.1/", "http://10.0.0.5/", "http://192.168.1.1/", "http://172.16.0.1/", "http://169.254.169.254/", "http://0.0.0.0/",
    "http://100.64.0.1/", "http://[::1]/", "http://[fd00::1]/", "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/",
    "http://2130706433/", "http://foo.internal/", "http://printer.local/", "http://intranet/", "https://example.com:8443/", "http://user:pw@example.com/"]) {
    assert.equal(validateTarget(bad).ok, false, bad);
  }
  assert.equal(validateTarget("http://8.8.8.8/").ok, false, "IP literals are not accepted");
});

test("healthy site passes all six checks, hides query strings, sends the polite UA", async () => {
  const log = [];
  const r = await runQuickCheck("https://good.example/?secret=abc", { fetch: mockFetch(goodRoutes, log) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.checks.map((c) => c.id), ["status", "robots", "meta_robots", "canonical", "sitemap", "title_description"]);
  for (const c of r.checks) {
    assert.ok(["pass", "problem"].includes(c.status));
    assert.equal(typeof c.evidence, "string");
    assert.equal(typeof c.fix, "string");
  }
  assert.equal(r.summary.problem, 0, JSON.stringify(r.checks, null, 1));
  assert.ok(!r.checked.includes("secret"));
  assert.ok(log.every((l) => l.ua === QUICK_UA));
  assert.ok(log.every((l) => l.redirect === "manual"));
});

test("problems: noindex header, canonical elsewhere, redirect chain, broken sitemap URL", async () => {
  const f = mockFetch({
    "https://bad.example/robots.txt": { status: 404, body: "" },
    "https://bad.example/old": { location: "https://bad.example/mid" },
    "https://bad.example/mid": { location: "/new" },
    "https://bad.example/new": { body: '<html><head><title>T</title><link rel="canonical" href="https://bad.example/other"></head></html>', headers: { "content-type": "text/html", "x-robots-tag": "noindex" } },
    "https://bad.example/sitemap.xml": { body: "<urlset><url><loc>https://bad.example/new</loc></url><url><loc>https://bad.example/gone</loc></url><url><loc>https://other.example/x</loc></url></urlset>" },
    "https://bad.example/gone": { status: 404, body: "" },
  });
  const r = await runQuickCheck("https://bad.example/old", { fetch: f });
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(by.status.status, "problem");
  assert.match(by.status.evidence, /2 redirects/);
  assert.equal(by.robots.status, "pass");
  assert.equal(by.meta_robots.status, "problem");
  assert.equal(by.canonical.status, "problem");
  assert.equal(by.sitemap.status, "problem");
  assert.match(by.sitemap.evidence, /gone → HTTP 404/);
  assert.match(by.sitemap.evidence, /other hosts/);
  assert.equal(by.title_description.status, "problem");
  assert.equal(r.summary.problem, 5);
});

test("cross-host redirect is reported, not followed; robots disallow stops our fetch", async () => {
  const log = [];
  const f = mockFetch({
    "https://x.example/robots.txt": { body: "User-agent: *\nDisallow: /blocked\n", headers: { "content-type": "text/plain" } },
    "https://x.example/": { location: "https://www.x.example/" },
    "https://x.example/blocked": { body: goodHtml },
  }, log);
  const r1 = await runQuickCheck("https://x.example/", { fetch: f });
  assert.equal(r1.checks[0].status, "problem");
  assert.match(r1.checks[0].evidence, /different host/);
  assert.ok(!log.some((l) => l.url.startsWith("https://www.x.example")));
  const r2 = await runQuickCheck("https://x.example/blocked", { fetch: f });
  assert.match(r2.checks[0].evidence, /robots\.txt disallows/);
  assert.ok(!log.some((l) => l.url === "https://x.example/blocked"));
  assert.equal(r2.checks[1].status, "problem", "Googlebot is also blocked by Disallow: /blocked");
});

test("sitemap index follows first child on same host only", async () => {
  const f = mockFetch({
    "https://i.example/robots.txt": { body: "Sitemap: https://i.example/index.xml\n", headers: { "content-type": "text/plain" } },
    "https://i.example/": { body: goodHtml.replace(/good\.example/g, "i.example") },
    "https://i.example/index.xml": { body: "<sitemapindex><sitemap><loc>https://i.example/s1.xml</loc></sitemap></sitemapindex>" },
    "https://i.example/s1.xml": { body: "<urlset><url><loc>https://i.example/</loc></url></urlset>" },
  });
  const r = await runQuickCheck("https://i.example/", { fetch: f });
  const sm = r.checks.find((c) => c.id === "sitemap");
  assert.equal(sm.status, "pass", sm.evidence);
  assert.match(sm.evidence, /sitemap index/);
});

test("timeouts: a slow server is reported as a problem, not a crash", async () => {
  const clock = fakeClock();
  const slow = (url, init) => new Promise((resolve, reject) => {
    const t = clock.setTimeout(() => resolve(new Response("", { status: 200 })), 5000);
    init.signal.addEventListener("abort", () => { clock.clearTimeout(t); const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
  });
  const r = await clock.run(() => actualRunQuickCheck("https://slow.example/", { fetch: slow, budgetMs: 1500, clock }));
  assert.equal(r.checks[0].status, "problem");
  assert.ok(r.elapsedMs < 4500, "elapsed " + r.elapsedMs);
});
