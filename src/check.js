// Indexing Quick Check core. Adapted from the PatchCrawl Worker quick check to run locally with fetch.
// Pure helpers are exported for tests; runQuickCheck does the network work.

export const QUICK_UA = "PatchCrawlQuickCheck/1.0 (+https://patchcrawl.withgrokbot.workers.dev)";
export const FETCH_TIMEOUT_MS = 3500;
export const TOTAL_BUDGET_MS = 20000;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_ROBOTS_BYTES = 512 * 1024;
const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;
const MAX_PROBE_BYTES = 64 * 1024;
const MAX_HOPS = 6;
export const SITEMAP_SAMPLE_LIMIT = 4;
// Allow a little extra time for the first connection to reach the site.
export const REQUEST_GAP_MS = 550;
export const BUDGET_MARGIN_MS = 1000;
const MIN_REQUEST_MS = 300;
const MIN_PROBE_MS = 500;

// ---------- URL guards ----------

function parseIPv4(h) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((n) => n > 255)) return null;
  return p;
}

export function isPrivateIPv4(p) {
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51) return true;
  if (a === 203 && b === 0) return true;
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

export function isPrivateIPv6(h) {
  const s = h.replace(/^\[|\]$/g, "").toLowerCase();
  if (s === "::" || s === "::1") return true;
  if (/^f[cd]/.test(s)) return true; // fc00::/7
  if (/^fe[89ab]/.test(s)) return true; // fe80::/10
  if (/^ff/.test(s)) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s) || /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (mapped) {
    if (mapped[0].includes(".")) {
      const p = parseIPv4(mapped[1]);
      return !p || isPrivateIPv4(p);
    }
    const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16);
    return isPrivateIPv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  }
  if (s.startsWith("::ffff:")) return true;
  if (/^64:ff9b:/.test(s)) return true; // NAT64
  if (/^2001:db8/.test(s)) return true;
  return false;
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".lan", ".home", ".corp", ".intranet", ".arpa", ".onion"];

// Returns { ok: true, url } or { ok: false, error }.
export function validateTarget(input) {
  if (typeof input !== "string") return { ok: false, error: "Please enter a URL." };
  let raw = input.trim();
  if (!raw) return { ok: false, error: "Please enter a URL." };
  if (raw.length > 2048) return { ok: false, error: "That URL is too long." };
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = "https://" + raw;
  let u;
  try { u = new URL(raw); } catch { return { ok: false, error: "That does not look like a valid URL." }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "Only http:// and https:// URLs can be checked." };
  if (u.username || u.password) return { ok: false, error: "URLs with a username or password cannot be checked." };
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { ok: false, error: "That URL has no host name." };
  if (u.port && u.port !== "80" && u.port !== "443") return { ok: false, error: "Only standard web ports (80 and 443) can be checked." };
  if (host.startsWith("[")) {
    if (isPrivateIPv6(host)) return { ok: false, error: "Private or internal addresses cannot be checked." };
    return { ok: false, error: "Please enter a domain name rather than an IP address." };
  }
  const v4 = parseIPv4(host);
  if (v4) {
    if (isPrivateIPv4(v4)) return { ok: false, error: "Private or internal addresses cannot be checked." };
    return { ok: false, error: "Please enter a domain name rather than an IP address." };
  }
  if (/^(0x[0-9a-f]+|\d+)$/.test(host)) return { ok: false, error: "Please enter a domain name rather than an IP address." };
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return { ok: false, error: "Private or internal addresses cannot be checked." };
  if (!host.includes(".")) return { ok: false, error: "Please enter a full domain name, such as example.com." };
  if (!/^[a-z0-9.-]+$/.test(host) && !host.startsWith("xn--")) {
    // URL already punycodes IDN hosts; anything else odd is rejected.
    if (!/^[a-z0-9.-]+$/.test(host)) return { ok: false, error: "That host name contains unsupported characters." };
  }
  u.hash = "";
  return { ok: true, url: u };
}

export function sameHost(a, b) {
  try { return new URL(a).hostname.toLowerCase() === new URL(b).hostname.toLowerCase(); } catch { return false; }
}

// Host + path only, for display in evidence. Query strings are dropped.
export function safeLabel(u) {
  try { const x = new URL(u); return x.origin + x.pathname + (x.search ? "?…" : ""); } catch { return String(u).split("?")[0]; }
}

// ---------- robots.txt ----------

export function parseRobots(text) {
  const groups = [];
  const sitemaps = [];
  let cur = null;
  let lastWasUA = false;
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  for (let line of lines) {
    const hash = line.indexOf("#");
    if (hash >= 0) line = line.slice(0, hash);
    line = line.trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!cur || !lastWasUA) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasUA = true;
      continue;
    }
    lastWasUA = false;
    if (key === "sitemap") { if (val) sitemaps.push(val); continue; }
    if ((key === "allow" || key === "disallow") && cur) cur.rules.push({ type: key, pattern: val });
  }
  return { groups, sitemaps };
}

// Pick the group for a crawler: exact/prefix product-token match, most specific token wins; else "*".
export function selectGroup(parsed, agentToken) {
  const token = agentToken.toLowerCase();
  let best = null, bestLen = -1;
  for (const g of parsed.groups) {
    for (const a of g.agents) {
      if (!a || a === "*") continue;
      const name = a.split("/")[0].trim();
      if (token === name || token.startsWith(name)) {
        if (name.length > bestLen) { bestLen = name.length; best = name; }
      }
    }
  }
  const want = best === null ? "*" : null;
  const rules = [];
  let matched = false;
  for (const g of parsed.groups) {
    const hit = g.agents.some((a) => {
      if (best !== null) return a.split("/")[0].trim() === best;
      return a === "*";
    });
    if (hit) { matched = true; rules.push(...g.rules); }
  }
  return { rules, matched, group: best !== null ? best : (matched ? "*" : null) };
}

function patternToRegex(pattern) {
  let p = pattern;
  let anchored = false;
  if (p.endsWith("$")) { anchored = true; p = p.slice(0, -1); }
  const esc = p.replace(/[.+?^\${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp("^" + esc + (anchored ? "$" : ""));
}

// Google-style: longest matching pattern wins; on a tie, Allow wins. Empty Disallow = allow all.
export function robotsAllows(rules, pathWithQuery) {
  let best = null;
  for (const r of rules) {
    if (r.pattern === "") continue; // empty value matches nothing (Disallow: empty means allow all)
    let re;
    try { re = patternToRegex(r.pattern); } catch { continue; }
    if (!re.test(pathWithQuery)) continue;
    const len = r.pattern.length;
    if (!best || len > best.len || (len === best.len && r.type === "allow" && best.type === "disallow")) best = { ...r, len };
  }
  if (!best) return { allowed: true, rule: null };
  return { allowed: best.type === "allow", rule: (best.type === "allow" ? "Allow: " : "Disallow: ") + best.pattern };
}

export function robotsDecision(parsed, agentToken, url) {
  const g = selectGroup(parsed, agentToken);
  const u = new URL(url);
  const d = robotsAllows(g.rules, u.pathname + u.search);
  return { ...d, group: g.group };
}

// ---------- HTML ----------

function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return _; } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return _; } })
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

function attrs(tag) {
  const out = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;
  const inner = tag.replace(/^<\s*[a-zA-Z0-9]+/, "").replace(/\/?>$/, "");
  let m;
  while ((m = re.exec(inner))) {
    let v = m[2] || "";
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1].toLowerCase()] = decodeEntities(v);
  }
  return out;
}

export function parseHtml(html) {
  let h = String(html || "");
  // Drop comments, and script/style/template bodies so tags inside them are ignored.
  h = h.replace(/<!--[\s\S]*?-->/g, "");
  const headEnd = h.search(/<body[\s>]/i);
  const noScript = h.replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, (m) => " ".repeat(0) + "");
  const titles = [];
  const tre = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/gi;
  let m;
  while ((m = tre.exec(noScript))) titles.push(decodeEntities(m[1]).replace(/\s+/g, " ").trim());
  // A <title> inside inline SVG is not the page title; prefer the first title in <head>.
  const headPart = headEnd > 0 ? noScript.slice(0, headEnd).replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, "") : noScript.replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, "");
  const headTitles = [];
  tre.lastIndex = 0;
  while ((m = tre.exec(headPart))) headTitles.push(decodeEntities(m[1]).replace(/\s+/g, " ").trim());
  const metas = [];
  const links = [];
  let base = null;
  const tagRe = /<(meta|link|base)\b[^>]*>/gi;
  while ((m = tagRe.exec(noScript))) {
    const a = attrs(m[0]);
    const t = m[1].toLowerCase();
    if (t === "meta") metas.push(a);
    else if (t === "link") links.push(a);
    else if (t === "base" && base === null && a.href) base = a.href;
  }
  const descriptions = metas.filter((a) => (a.name || "").toLowerCase() === "description").map((a) => (a.content || "").replace(/\s+/g, " ").trim());
  const robotsMeta = metas.filter((a) => ["robots", "googlebot"].includes((a.name || "").toLowerCase())).map((a) => ({ name: a.name.toLowerCase(), content: a.content || "" }));
  const canonicals = links.filter((a) => (a.rel || "").toLowerCase().split(/\s+/).includes("canonical") && a.href !== undefined).map((a) => a.href.trim());
  return { titles: headTitles.length ? headTitles : titles, descriptions, robotsMeta, canonicals, base };
}

// ---------- sitemap ----------

export function parseSitemap(xml) {
  let x = String(xml || "").replace(/^\uFEFF/, "");
  x = x.replace(/<!--[\s\S]*?-->/g, "");
  const root = /<\s*(?:[a-zA-Z0-9_.-]+:)?(urlset|sitemapindex)\b/i.exec(x);
  if (!root) {
    const looksHtml = /<\s*(!doctype\s+html|html)\b/i.test(x);
    return { ok: false, kind: null, locs: [], error: looksHtml ? "The response is an HTML page, not XML." : "No <urlset> or <sitemapindex> root element found." };
  }
  const kind = root[1].toLowerCase();
  const close = new RegExp("<\\/\\s*(?:[a-zA-Z0-9_.-]+:)?" + kind + "\\s*>", "i");
  if (!close.test(x)) return { ok: false, kind, locs: [], error: "The XML is cut off or malformed (missing closing </" + kind + ">)." };
  const locs = [];
  const entry = kind === "urlset" ? "url" : "sitemap";
  const entryRe = new RegExp("<\\s*(?:[a-zA-Z0-9_.-]+:)?" + entry + "\\b[^>]*>([\\s\\S]*?)<\\/\\s*(?:[a-zA-Z0-9_.-]+:)?" + entry + "\\s*>", "gi");
  let m;
  while ((m = entryRe.exec(x))) {
    const lm = /<\s*(?:[a-zA-Z0-9_.-]+:)?loc\b[^>]*>([\s\S]*?)<\/\s*(?:[a-zA-Z0-9_.-]+:)?loc\s*>/i.exec(m[1]);
    if (!lm) continue;
    let v = lm[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
    v = decodeEntities(v);
    if (v) locs.push(v);
  }
  return { ok: true, kind, locs, error: null };
}

// ---------- fetching ----------

async function readCapped(res, cap) {
  if (!res.body) return { text: "", bytes: 0, truncated: false, buf: new Uint8Array() };
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0, truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
        if (total >= cap) { truncated = true; try { await reader.cancel(); } catch {} break; }
      }
    }
  } catch (e) {
    // aborted mid-body
  }
  const buf = new Uint8Array(Math.min(total, cap));
  let off = 0;
  for (const c of chunks) { const n = Math.min(c.byteLength, buf.length - off); if (n <= 0) break; buf.set(c.subarray(0, n), off); off += n; }
  return { buf, bytes: buf.length, truncated };
}

async function maybeGunzip(buf) {
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      const ds = new DecompressionStream("gzip");
      const stream = new Blob([buf]).stream().pipeThrough(ds);
      const out = await readCapped({ body: stream }, MAX_SITEMAP_BYTES);
      return out.buf;
    } catch { return buf; }
  }
  return buf;
}

const decode = (buf) => new TextDecoder("utf-8", { fatal: false }).decode(buf);

// One queue per run. Every GET, including each redirect hop, waits for the
// previous response to finish and starts at least REQUEST_GAP_MS after it started.
function createRequester(fetchImpl, deadline, injected, started) {
  const clock = injected || {
    now: () => performance.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  let lastStart = null;
  let queue = Promise.resolve();
  let halted = false;
  const trace = [];
  const waitNeeded = () => lastStart === null ? 0 : Math.max(0, REQUEST_GAP_MS - (clock.now() - lastStart));
  const canStart = (min = MIN_REQUEST_MS) => !halted && deadline - (clock.now() + waitNeeded()) >= min;
  const skipped = () => ({ error: "timeout", status: null, headers: null, skipped: true });
  const sleep = (ms) => new Promise((resolve) => clock.setTimeout(resolve, ms));

  async function perform(url, cap, min) {
    if (!canStart(min)) return skipped();
    while (waitNeeded() > 0) await sleep(waitNeeded());
    const start = clock.now();
    const remaining = deadline - start;
    if (halted || remaining < min) return skipped();
    lastStart = start;
    const entry = { url: safeLabel(url), startMs: start - started, endMs: null };
    trace.push(entry);
    const ctl = new AbortController();
    let timedOut = false;
    let finished = false;
    let timer, graceTimer, expire;
    const timeout = new Promise((resolve) => { expire = resolve; });

    const work = (async () => {
      try {
        const init = {
          method: "GET",
          redirect: "manual",
          signal: ctl.signal,
          headers: { "user-agent": QUICK_UA, "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5" },
        };
        // The DNS guard may delay the actual request; measure the gap from when it is sent.
        const res = fetchImpl.reportsDispatch
          ? await fetchImpl(url, init, () => {
              lastStart = clock.now();
              entry.startMs = lastStart - started;
            })
          : await fetchImpl(url, init);
        if (timedOut) {
          if (res && res.body) res.body.cancel().catch(() => {});
          return { error: "timeout", status: null, headers: null };
        }
        const body = cap > 0 ? await readCapped(res, cap) : (res.body ? (await res.body.cancel().catch(() => {}), { buf: new Uint8Array(), truncated: false }) : { buf: new Uint8Array(), truncated: false });
        if (timedOut || ctl.signal.aborted) return { error: "timeout", status: null, headers: null };
        return { status: res.status, headers: res.headers, ...body };
      } catch (e) {
        const msg = timedOut || String((e && e.name) || "") === "AbortError" ? "timeout" : "network";
        return { error: msg, status: null, headers: null };
      } finally {
        finished = true;
      }
    })();

    timer = clock.setTimeout(() => {
      timedOut = true;
      ctl.abort();
      expire({ error: "timeout", status: null, headers: null });
    }, Math.min(FETCH_TIMEOUT_MS, remaining));

    try {
      const result = await Promise.race([work, timeout]);
      if (timedOut && !finished) {
        await Promise.race([work, new Promise((resolve) => { graceTimer = clock.setTimeout(resolve, 100); })]);
        // If the transport did not stop, do not overlap it with another request.
        if (!finished) halted = true;
      }
      return timedOut ? { error: "timeout", status: null, headers: null } : result;
    } finally {
      clock.clearTimeout(timer);
      if (graceTimer !== undefined) clock.clearTimeout(graceTimer);
      entry.endMs = clock.now() - started;
    }
  }

  return {
    now: () => clock.now(),
    canStart,
    trace,
    get(url, cap, min = MIN_REQUEST_MS) {
      const next = queue.then(() => perform(url, cap, min));
      queue = next.catch(() => {});
      return next;
    },
  };
}

const isRedirect = (s) => [301, 302, 303, 307, 308].includes(s);

// Follow redirects only while they stay on the submitted host.
async function follow(startUrl, host, deadline, cap, requester, robotsGate) {
  const chain = [];
  let current = startUrl;
  for (let i = 0; i <= MAX_HOPS; i++) {
    if (robotsGate) {
      const g = robotsGate(current);
      if (g && !g.allowed) { chain.push({ url: current, status: null, note: "robots-disallowed" }); return { chain, blockedByRobots: g, finalUrl: current }; }
    }
    const r = await requester.get(current, cap);
    if (r.error) { chain.push({ url: current, status: null, note: r.error }); return { chain, error: r.error, finalUrl: current }; }
    const hop = { url: current, status: r.status };
    chain.push(hop);
    if (!isRedirect(r.status)) return { chain, final: r, finalUrl: current };
    const loc = r.headers.get("location");
    if (!loc) { hop.note = "redirect without Location header"; return { chain, final: r, finalUrl: current }; }
    let next;
    try { next = new URL(loc, current); } catch { hop.note = "invalid Location header"; return { chain, final: r, finalUrl: current }; }
    const v = validateTarget(next.href);
    if (!v.ok) { hop.note = "redirects to a blocked target"; chain.push({ url: next.origin + next.pathname, status: null, note: "blocked" }); return { chain, blockedTarget: true, finalUrl: current }; }
    next = v.url;
    if (next.hostname.toLowerCase() !== host) {
      chain.push({ url: next.href, status: null, note: "other host, not followed" });
      return { chain, crossHost: next.href, finalUrl: current, redirectStatus: r.status };
    }
    if (next.protocol !== new URL(current).protocol) hop.note = "scheme change";
    current = next.href;
  }
  return { chain, tooMany: true, finalUrl: current };
}

// ---------- checks ----------

const chk = (id, name, status, evidence, fix) => ({ id, name, status, evidence, fix });

export async function runQuickCheck(inputUrl, opts = {}) {
  const fetchImpl = opts.fetch || fetch;
  const started = opts.clock ? opts.clock.now() : performance.now();
  const budget = opts.budgetMs || TOTAL_BUDGET_MS;
  const deadline = started + budget - Math.min(BUDGET_MARGIN_MS, Math.floor(budget / 9));
  const requester = createRequester(fetchImpl, deadline, opts.clock, started);
  let sitemapSample = null;
  const target = new URL(inputUrl);
  const host = target.hostname.toLowerCase();
  const origin = target.origin;
  const checks = [];
  const notes = [];

  // robots.txt first (always allowed to fetch robots.txt itself)
  const robotsUrl = origin + "/robots.txt";
  const robotsRes = await follow(robotsUrl, host, deadline, MAX_ROBOTS_BYTES, requester, null);
  let robots = { found: false, status: null, parsed: { groups: [], sitemaps: [] }, text: "" };
  {
    const last = robotsRes.chain[robotsRes.chain.length - 1];
    if (robotsRes.final) {
      robots.status = robotsRes.final.status;
      const ct = (robotsRes.final.headers.get("content-type") || "").toLowerCase();
      const text = decode(robotsRes.final.buf || new Uint8Array());
      const looksHtml = /<\s*(!doctype\s+html|html)\b/i.test(text.slice(0, 2000)) || ct.includes("text/html");
      if (robotsRes.final.status === 200 && !looksHtml) { robots.found = true; robots.text = text; robots.parsed = parseRobots(text); }
      else if (robotsRes.final.status === 200 && looksHtml) { robots.html = true; }
    } else {
      robots.status = last ? last.status : null;
    }
    robots.chain = robotsRes.chain;
    robots.crossHost = robotsRes.crossHost || null;
    robots.error = robotsRes.error || null;
  }

  const ourGate = (u) => {
    if (!robots.found) return { allowed: true };
    if (new URL(u).pathname === "/robots.txt") return { allowed: true };
    return robotsDecision(robots.parsed, "patchcrawlquickcheck", u);
  };

  // 1. Status + redirect chain (the submitted URL)
  const page = await follow(target.href, host, deadline, MAX_HTML_BYTES, requester, ourGate);
  const pageFinal = page.final || null;
  const chainText = page.chain.map((h) => safeLabel(h.url) + " → " + (h.status === null ? (h.note === "robots-disallowed" ? "not fetched" : h.note === "other host, not followed" ? "not followed" : h.note || "no response") : "HTTP " + h.status)).join("; ");
  if (page.blockedByRobots) {
    checks.push(chk("status", "HTTP status and redirects", "problem",
      "Not checked: the site's robots.txt disallows " + (page.blockedByRobots.rule || "this URL") + " for our checker (PatchCrawlQuickCheck), so we did not fetch the page.",
      "If this page should be checked, allow it in robots.txt, or run the check on a page that is allowed."));
  } else if (page.error) {
    checks.push(chk("status", "HTTP status and redirects", "problem",
      page.error === "timeout" ? "The page did not respond within the time limit. Chain: " + chainText : "The page could not be reached (connection or DNS error). Chain: " + chainText,
      "Make sure the site is online and responds quickly to requests."));
  } else if (page.crossHost) {
    checks.push(chk("status", "HTTP status and redirects", "problem",
      "The URL redirects to a different host, which this quick check does not follow. Chain: " + chainText,
      "Check that the redirect to " + safeLabel(page.crossHost) + " is intended, then run the check on the final address."));
  } else if (page.blockedTarget) {
    checks.push(chk("status", "HTTP status and redirects", "problem", "The URL redirects to an address that cannot be checked. Chain: " + chainText, "Point the redirect at a normal public https:// URL."));
  } else if (page.tooMany) {
    checks.push(chk("status", "HTTP status and redirects", "problem", "More than " + MAX_HOPS + " redirects in a row. Chain: " + chainText, "Reduce the redirect chain to a single hop to the final URL."));
  } else {
    const s = pageFinal.status;
    const hops = page.chain.length - 1;
    if (s === 200 && hops === 0) checks.push(chk("status", "HTTP status and redirects", "pass", "The URL returned HTTP 200 with no redirects.", "No change needed."));
    else if (s === 200 && hops === 1) checks.push(chk("status", "HTTP status and redirects", "pass", "The URL redirects once and ends at HTTP 200. Chain: " + chainText, "No change needed, as long as the redirect is intended. Linking the final URL directly avoids the extra hop."));
    else if (s === 200) checks.push(chk("status", "HTTP status and redirects", "problem", "The URL ends at HTTP 200 after " + hops + " redirect" + (hops > 1 ? "s" : "") + ". Chain: " + chainText, hops > 1 ? "Link and list the final URL directly so there is at most one redirect." : "If this redirect is permanent, link and list the final URL directly (for example in your sitemap and canonical)."));
    else checks.push(chk("status", "HTTP status and redirects", "problem", "The URL ended at HTTP " + s + ". Chain: " + chainText, s >= 500 ? "Fix the server error so the page returns HTTP 200." : s === 404 || s === 410 ? "Restore the page or redirect it once to the closest live page." : s === 401 || s === 403 ? "Allow public access if this page should be indexed." : "Make the page return HTTP 200."));
  }

  // 2. robots.txt for Googlebot
  {
    const g = robotsDecision(robots.parsed, "googlebot", page.finalUrl && !page.crossHost ? page.finalUrl : target.href);
    const rstat = robots.status;
    if (robots.error) {
      checks.push(chk("robots", "robots.txt and Googlebot access", "problem", "robots.txt could not be fetched (" + (robots.error === "timeout" ? "timed out" : "connection error") + ").", "Make sure " + safeLabel(robotsUrl) + " responds quickly."));
    } else if (robots.crossHost) {
      checks.push(chk("robots", "robots.txt and Googlebot access", "problem", "robots.txt redirects to another host (" + safeLabel(robots.crossHost) + "), which was not followed.", "Serve robots.txt directly from " + host + "/robots.txt."));
    } else if (robots.html) {
      checks.push(chk("robots", "robots.txt and Googlebot access", "problem", "robots.txt returned HTTP 200 but the content is an HTML page, not a robots file.", "Serve a plain-text robots.txt, or return HTTP 404 if you do not use one."));
    } else if (robots.found) {
      if (g.allowed) checks.push(chk("robots", "robots.txt and Googlebot access", "pass", "robots.txt returned HTTP 200. Googlebot is allowed to fetch this URL" + (g.rule ? " (matched " + g.rule + " in the " + g.group + " group)" : g.group ? " (no blocking rule in the " + g.group + " group)" : " (no matching group)") + ".", "No change needed."));
      else checks.push(chk("robots", "robots.txt and Googlebot access", "problem", "robots.txt blocks Googlebot from this URL (matched " + g.rule + " in the " + g.group + " group).", "Remove or narrow that Disallow rule if this page should appear in Google."));
    } else if (rstat === 404 || rstat === 410 || (rstat >= 400 && rstat < 500)) {
      checks.push(chk("robots", "robots.txt and Googlebot access", "pass", "No robots.txt found (HTTP " + rstat + "). Google treats a missing robots.txt as allowing all crawlers.", "Optional: add a robots.txt that lists your sitemap."));
    } else if (rstat >= 500) {
      checks.push(chk("robots", "robots.txt and Googlebot access", "problem", "robots.txt returned HTTP " + rstat + ". When robots.txt returns a server error, Google may pause crawling.", "Make robots.txt return HTTP 200, or HTTP 404 if you do not use one."));
    } else {
      checks.push(chk("robots", "robots.txt and Googlebot access", "problem", "robots.txt could not be read (status " + (rstat === null || rstat === undefined ? "none" : rstat) + ").", "Serve robots.txt directly from " + host + "/robots.txt."));
    }
  }

  const html = pageFinal && pageFinal.status === 200 ? decode(pageFinal.buf || new Uint8Array()) : null;
  const parsed = html !== null ? parseHtml(html) : null;
  const pageUrl = page.finalUrl || target.href;
  const notHtmlReason = page.blockedByRobots ? "Not checked: robots.txt disallows this page for our checker." : page.crossHost ? "Not checked: the URL redirects to another host." : page.error ? "Not checked: the page could not be fetched." : pageFinal ? "Not checked: the page returned HTTP " + pageFinal.status + ", not 200." : "Not checked: the page could not be fetched.";

  // 3. robots meta + X-Robots-Tag
  if (!parsed) {
    checks.push(chk("meta_robots", "robots meta and X-Robots-Tag", "problem", notHtmlReason, "Make the page return HTTP 200 so its indexing directives can be read."));
  } else {
    const xr = pageFinal.headers.get("x-robots-tag") || "";
    const metaStr = parsed.robotsMeta.map((r) => r.name + ': "' + r.content + '"').join(", ");
    const all = (parsed.robotsMeta.map((r) => r.content).join(",") + "," + xr).toLowerCase();
    const noindex = /\bnoindex\b|\bnone\b/.test(all);
    const nofollow = /\bnofollow\b|\bnone\b/.test(all);
    const seen = (metaStr ? "Meta robots: " + metaStr + ". " : "No robots meta tag. ") + (xr ? 'X-Robots-Tag header: "' + xr + '".' : "No X-Robots-Tag header.");
    if (noindex) checks.push(chk("meta_robots", "robots meta and X-Robots-Tag", "problem", "A noindex directive is present, so Google is asked not to index this page. " + seen, "If this page should be indexed, remove the noindex directive."));
    else if (nofollow) checks.push(chk("meta_robots", "robots meta and X-Robots-Tag", "problem", "A nofollow directive is present: the page can be indexed, but Google is asked not to follow its links. " + seen, "Remove nofollow unless you intentionally want links on this page ignored."));
    else checks.push(chk("meta_robots", "robots meta and X-Robots-Tag", "pass", "No noindex or nofollow directive found. " + seen, "No change needed."));
  }

  // 4. canonical
  if (!parsed) {
    checks.push(chk("canonical", "Canonical tag", "problem", notHtmlReason, "Make the page return HTTP 200 so its canonical can be read."));
  } else if (parsed.canonicals.length === 0) {
    checks.push(chk("canonical", "Canonical tag", "problem", "No <link rel=\"canonical\"> tag found in the HTML.", 'Add <link rel="canonical" href="' + safeLabel(pageUrl) + '"> (absolute URL) to the page head.'));
  } else {
    const rawCanon = parsed.canonicals[0];
    let baseForCanon = pageUrl;
    if (parsed.base) { try { baseForCanon = new URL(parsed.base, pageUrl).href; } catch {} }
    const absolute = /^https?:\/\//i.test(rawCanon);
    let cu = null;
    try { cu = new URL(rawCanon, baseForCanon); } catch {}
    const issues = [];
    if (parsed.canonicals.length > 1) issues.push("there are " + parsed.canonicals.length + " canonical tags");
    if (!absolute) issues.push("it is relative, not absolute");
    if (cu && cu.hostname.toLowerCase() !== host) issues.push("it points to a different host (" + cu.hostname + ")");
    if (cu && !/^https?:$/.test(cu.protocol)) issues.push("it uses a non-web scheme");
    let pointsElsewhere = false;
    if (cu && cu.hostname.toLowerCase() === host) {
      const a = new URL(pageUrl);
      if (cu.protocol !== a.protocol || cu.pathname !== a.pathname || (cu.search && cu.search !== a.search)) pointsElsewhere = true;
    }
    const shown = cu ? safeLabel(cu.href) : rawCanon;
    if (issues.length) {
      checks.push(chk("canonical", "Canonical tag", "problem", "Canonical: " + shown + ". Problem: " + issues.join("; ") + ".", "Use one absolute canonical URL on the same host, for example " + safeLabel(pageUrl) + "."));
    } else if (pointsElsewhere) {
      checks.push(chk("canonical", "Canonical tag", "problem", "The canonical is absolute and on the same host, but points to a different URL: " + shown + " (page: " + safeLabel(pageUrl) + "). That tells Google to index the other URL instead.", "If this page should be indexed itself, set the canonical to its own URL."));
    } else {
      checks.push(chk("canonical", "Canonical tag", "pass", "Canonical is present, absolute, on the same host, and points to this page: " + shown + ".", "No change needed."));
    }
  }

  // 5. sitemap
  {
    const declared = robots.parsed.sitemaps || [];
    const candidates = [];
    let skippedOtherHost = 0;
    for (const s of declared) {
      try {
        const su = new URL(s, origin);
        const v = validateTarget(su.href);
        if (!v.ok) { skippedOtherHost++; continue; }
        if (su.hostname.toLowerCase() !== host) { skippedOtherHost++; continue; }
        if (!candidates.includes(v.url.href)) candidates.push(v.url.href);
      } catch { skippedOtherHost++; }
    }
    const fromRobots = candidates.length > 0;
    if (!candidates.includes(origin + "/sitemap.xml")) candidates.push(origin + "/sitemap.xml");
    let found = null;
    let sitemapTimedOut = false;
    const sitemapTimeout = () => chk("sitemap", "XML sitemap", "problem", "Sitemap could not be read within the time limit", "Run the check again later, or review the site's response times.");
    const tried = [];
    const sitemapCandidates = candidates.slice(0, 3);
    for (let ci = 0; ci < sitemapCandidates.length; ci++) {
      const c = sitemapCandidates[ci];
      const gate = ourGate(c);
      if (!gate.allowed) { tried.push(safeLabel(c) + " → disallowed by robots.txt for our checker"); continue; }
      const r = await follow(c, host, deadline, MAX_SITEMAP_BYTES, requester, ourGate);
      if (r.final && r.final.status === 200) { found = { url: r.finalUrl, res: r.final, chain: r.chain }; break; }
      if (r.error === "timeout") sitemapTimedOut = true;
      const last = r.chain[r.chain.length - 1];
      tried.push(safeLabel(c) + " → " + (r.final ? "HTTP " + r.final.status : r.crossHost ? "redirects to another host" : last && last.note ? last.note : "no response"));
      if (requester.now() > deadline - 500 || !requester.canStart()) {
        if (sitemapCandidates.slice(ci + 1).some((next) => ourGate(next).allowed)) sitemapTimedOut = true;
        break;
      }
    }
    const src = fromRobots ? "listed in robots.txt" : "default location";
    if (!found) {
      if (sitemapTimedOut) checks.push(sitemapTimeout());
      else checks.push(chk("sitemap", "XML sitemap", "problem", "No readable sitemap found (" + src + " tried). " + tried.join("; ") + "." + (skippedOtherHost ? " " + skippedOtherHost + " Sitemap: line(s) on other hosts or invalid were skipped." : ""), "Publish an XML sitemap at " + host + "/sitemap.xml and add \"Sitemap: " + origin + "/sitemap.xml\" to robots.txt."));
    } else {
      const buf = await maybeGunzip(found.res.buf || new Uint8Array());
      let sm = parseSitemap(decode(buf));
      let smUrl = found.url;
      let indexNote = "";
      if (sm.ok && sm.kind === "sitemapindex") {
        const child = sm.locs[0];
        let childUrl = null;
        try { childUrl = new URL(child, smUrl); } catch {}
        if (!child) { sm = { ok: false, error: "The sitemap index lists no child sitemaps." }; }
        else if (!childUrl || childUrl.hostname.toLowerCase() !== host || !validateTarget(childUrl.href).ok) { indexNote = " It is a sitemap index whose first child (" + (childUrl ? safeLabel(childUrl.href) : child) + ") is on another host, so it was not followed."; sm = { ok: true, kind: "sitemapindex", locs: [], skippedChild: true }; }
        else if (!ourGate(childUrl.href).allowed) { indexNote = " Its first child is disallowed by robots.txt for our checker, so it was not fetched."; sm = { ok: true, kind: "sitemapindex", locs: [], skippedChild: true }; }
        else {
          const cr = await follow(childUrl.href, host, deadline, MAX_SITEMAP_BYTES, requester, ourGate);
          if (cr.final && cr.final.status === 200) {
            const csm = parseSitemap(decode(await maybeGunzip(cr.final.buf || new Uint8Array())));
            indexNote = " It is a sitemap index; followed its first child " + safeLabel(cr.finalUrl) + ".";
            sm = csm.ok && csm.kind === "sitemapindex" ? { ok: true, kind: "urlset", locs: [], nested: true } : csm;
            smUrl = cr.finalUrl;
            if (csm.ok && csm.kind === "sitemapindex") indexNote += " That child is itself an index, which was not followed further.";
          } else {
            if (cr.error === "timeout") sitemapTimedOut = true;
            indexNote = " It is a sitemap index, but its first child " + safeLabel(childUrl.href) + " returned " + (cr.final ? "HTTP " + cr.final.status : "no usable response") + ".";
            sm = { ok: false, error: "child sitemap unreadable" };
          }
        }
      }
      if (!sm.ok && sitemapTimedOut) {
        checks.push(sitemapTimeout());
      } else if (!sm.ok) {
        checks.push(chk("sitemap", "XML sitemap", "problem", "Found " + safeLabel(found.url) + " (HTTP 200), but it is not valid sitemap XML: " + sm.error + indexNote, "Serve a valid XML sitemap with a <urlset> or <sitemapindex> root."));
      } else if (sm.skippedChild || sm.nested) {
        checks.push(chk("sitemap", "XML sitemap", "problem", "Found " + safeLabel(found.url) + " (HTTP 200, " + src + ")." + indexNote, "Make sure the child sitemaps are on the same host and reachable."));
      } else {
        const sameHostUrls = [];
        let otherHost = 0, invalid = 0;
        for (const l of sm.locs) {
          let lu = null;
          try { lu = new URL(l, smUrl); } catch { invalid++; continue; }
          if (!validateTarget(lu.href).ok) { invalid++; continue; }
          if (lu.hostname.toLowerCase() !== host) { otherHost++; continue; }
          sameHostUrls.push(lu.href);
        }
        const sample = sameHostUrls.slice(0, SITEMAP_SAMPLE_LIMIT);
        const results = [];
        let stoppedForTime = false;
        for (const u of sample) {
          const gate = ourGate(u);
          if (!gate.allowed) { results.push({ url: u, status: "robots" }); continue; }
          if (!requester.canStart(MIN_PROBE_MS)) { stoppedForTime = true; break; }
          const r = await requester.get(u, 0, MIN_PROBE_MS);
          if (r.skipped) { stoppedForTime = true; break; }
          results.push({ url: u, status: r.error ? r.error : r.status, location: r.headers ? r.headers.get("location") : null });
        }
        const checkedCount = results.filter((r) => r.status !== "robots").length;
        const okCount = results.filter((r) => r.status === 200).length;
        const bad = results.filter((r) => r.status !== 200);
        sitemapSample = { checked: checkedCount, total: sm.locs.length, limit: SITEMAP_SAMPLE_LIMIT, stoppedForTime };
        const badText = bad.slice(0, 8).map((r) => safeLabel(r.url) + " → " + (r.status === "robots" ? "disallowed by robots.txt for our checker" : r.status === "timeout" ? "timed out" : r.status === "network" ? "connection error" : "HTTP " + r.status)).join("; ");
        const extra = (stoppedForTime ? " Stopped early because of the time limit; remaining URLs were not checked." : "") + (otherHost ? " " + otherHost + " URL(s) on other hosts were not checked." : "") + (invalid ? " " + invalid + " invalid URL(s) ignored." : "");
        const head = "Found " + safeLabel(found.url) + " (HTTP 200, " + src + ", valid " + (found.url === smUrl ? sm.kind : "sitemap") + ")." + indexNote + " It lists " + sm.locs.length + " URL(s). Checked " + checkedCount + " of " + sm.locs.length + " sitemap URLs. ";
        if (sample.length === 0) {
          checks.push(chk("sitemap", "XML sitemap", "problem", head + "No URLs on " + host + " were available to check." + extra, "List the site's canonical https:// URLs in the sitemap."));
        } else if (bad.length === 0 && otherHost === 0 && !stoppedForTime) {
          checks.push(chk("sitemap", "XML sitemap", "pass", head + (okCount === 1 ? "The checked URL returned HTTP 200." : "All " + okCount + " checked URLs returned HTTP 200.") + extra, "No change needed."));
        } else if (bad.length === 0 && !stoppedForTime) {
          checks.push(chk("sitemap", "XML sitemap", "problem", head + "All " + okCount + " checked URLs on this host returned HTTP 200." + extra, "List only URLs on " + host + " in this sitemap."));
        } else {
          const summaryText = okCount + " of " + checkedCount + " checked URLs returned HTTP 200." + (badText ? " Others: " + badText + "." : "");
          const fix = bad.length === 0 && otherHost === 0 && stoppedForTime
            ? "Run the quick check again later, or review the site's response times."
            : "Keep only URLs that return HTTP 200 directly in the sitemap; remove or replace redirects, errors and blocked URLs.";
          checks.push(chk("sitemap", "XML sitemap", "problem", head + summaryText + extra, fix));
        }
      }
    }
  }

  // 6. title + meta description
  if (!parsed) {
    checks.push(chk("title_description", "Title and meta description", "problem", notHtmlReason, "Make the page return HTTP 200 so its title and description can be read."));
  } else {
    const title = parsed.titles.find((t) => t.length > 0);
    const desc = parsed.descriptions.find((d) => d.length > 0);
    const tLen = title ? [...title].length : 0;
    const dLen = desc ? [...desc].length : 0;
    const tText = title ? 'Title present (' + tLen + ' characters): "' + (title.length > 90 ? title.slice(0, 90) + "…" : title) + '".' : parsed.titles.length ? "A <title> tag is present but empty." : "No <title> tag found.";
    const dText = desc ? 'Meta description present (' + dLen + ' characters).' : parsed.descriptions.length ? "A meta description tag is present but empty." : "No meta description found.";
    const dup = (parsed.titles.filter((t) => t).length > 1 ? " Note: " + parsed.titles.filter((t) => t).length + " title tags found." : "") + (parsed.descriptions.filter((d) => d).length > 1 ? " Note: " + parsed.descriptions.filter((d) => d).length + " meta descriptions found." : "");
    if (title && desc) checks.push(chk("title_description", "Title and meta description", "pass", tText + " " + dText + dup, dup ? "Keep a single title and a single meta description." : "No change needed."));
    else checks.push(chk("title_description", "Title and meta description", "problem", tText + " " + dText + dup, !title && !desc ? "Add a unique <title> and a meta description to the page head." : !title ? "Add a descriptive <title> to the page head." : 'Add <meta name="description" content="…"> to the page head.'));
  }

  const summary = { pass: checks.filter((c) => c.status === "pass").length, problem: checks.filter((c) => c.status === "problem").length, total: checks.length };
  return {
    ok: true,
    checked: safeLabel(target.href),
    host,
    checks,
    summary,
    elapsedMs: Math.round(requester.now() - started),
    sitemapSample,
    ...(opts.diagnostics ? { requestTrace: requester.trace } : {}),
    notes,
  };
}
