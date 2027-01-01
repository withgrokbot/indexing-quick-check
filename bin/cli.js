#!/usr/bin/env node
// indexing-quick-check: free indexing checks for one public URL.
import fs from "node:fs";
import { validateTarget, runQuickCheck, safeLabel } from "../src/check.js";
import { guardedFetch } from "../src/guard.js";
import { checkedPageLink } from "../src/links.js";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const HELP = `indexing-quick-check ${VERSION}

Free indexing checks for one public URL: HTTP status and redirects, robots.txt
and Googlebot access, robots meta and X-Robots-Tag, canonical, XML sitemap plus
the status of its first 4 URLs, and title and meta description.

Usage:
  npx github:withgrokbot/indexing-quick-check <url> [options]
  indexing-quick-check <url> [options]

Options:
  --json             Print the full result as JSON.
  --warn-only        Always exit 0 when the check ran, even if problems were found.
  --no-color         Plain output (also honoured: NO_COLOR).
  --budget <ms>      Total time budget for the check (default 20000, max 60000).
  -h, --help         Show this help.
  -v, --version      Show the version.

Exit codes:
  0  every check passed (or --warn-only)
  1  at least one problem was found
  2  usage error, or the URL cannot be checked

Requests to the checked site run one at a time and start at least 550 ms apart.

Online version: https://patchcrawl.withgrokbot.workers.dev/quick-check
`;

export function parseArgs(argv) {
  const o = { url: null, json: false, warnOnly: false, color: null, budgetMs: null, help: false, version: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "--warn-only") o.warnOnly = true;
    else if (a === "--no-color") o.color = false;
    else if (a === "--color") o.color = true;
    else if (a === "-h" || a === "--help") o.help = true;
    else if (a === "-v" || a === "--version") o.version = true;
    else if (a === "--budget" || a.startsWith("--budget=")) {
      const v = a.includes("=") ? a.slice(9) : argv[++i];
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1000 || n > 60000) { o.error = "--budget must be between 1000 and 60000 milliseconds."; return o; }
      o.budgetMs = n;
    } else if (a.startsWith("-") && a !== "-") { o.error = "Unknown option: " + a; return o; }
    else if (o.url === null) o.url = a;
    else { o.error = "Only one URL can be checked at a time."; return o; }
  }
  return o;
}

const useColor = (o, stream) => o.color === true || (o.color !== false && stream.isTTY && !process.env.NO_COLOR);
const paint = (on, code, s) => (on ? "\x1b[" + code + "m" + s + "\x1b[0m" : s);

function wrap(text, width, indent) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if (cur && (cur.length + 1 + w.length) > width) { lines.push(cur); cur = w; }
    else cur = cur ? cur + " " + w : w;
  }
  if (cur) lines.push(cur);
  return lines.map((l, i) => (i ? indent : "") + l).join("\n");
}

export function formatTable(result, color = false) {
  const width = Math.max(60, Math.min(100, (process.stdout.columns || 100) - 2));
  const out = [];
  out.push("Indexing Quick Check: " + result.checked);
  out.push("");
  result.checks.forEach((c, i) => {
    const tag = c.status === "pass" ? paint(color, "32", "PASS   ") : paint(color, "31", "PROBLEM");
    out.push(tag + "  " + (i + 1) + ". " + c.name);
    out.push("         " + wrap(c.evidence, width - 9, "         "));
    if (c.status !== "pass" || c.fix !== "No change needed.") out.push("         " + paint(color, "2", "Fix: " + wrap(c.fix, width - 14, "         ")));
    out.push("");
  });
  const s = result.summary;
  out.push(s.problem === 0
    ? paint(color, "32", s.pass + " of " + s.total + " checks passed.")
    : paint(color, "31", s.problem + " problem" + (s.problem === 1 ? "" : "s") + " found") + ", " + s.pass + " of " + s.total + " checks passed.");
  if (result.sitemapSample) out.push("Checked " + result.sitemapSample.checked + " of " + result.sitemapSample.total + " sitemap URLs.");
  out.push("Checked in " + (result.elapsedMs / 1000).toFixed(1) + " s. This checks live responses only; it does not read Google's index and makes no ranking promises.");
  out.push("Check this page in your browser: " + checkedPageLink(result, "cli"));
  out.push("Full report: https://patchcrawl.withgrokbot.workers.dev/quick-check");
  return out.join("\n") + "\n";
}

export function exitCodeFor(result, warnOnly) {
  if (warnOnly) return 0;
  return result.summary.problem > 0 ? 1 : 0;
}

export async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const o = parseArgs(argv);
  if (o.help) { stdout.write(HELP); return 0; }
  if (o.version) { stdout.write(VERSION + "\n"); return 0; }
  if (o.error) { stderr.write(o.error + "\n\n" + HELP); return 2; }
  if (!o.url) { stderr.write("Please provide a URL.\n\n" + HELP); return 2; }
  const v = validateTarget(o.url);
  if (!v.ok) {
    if (o.json) stdout.write(JSON.stringify({ ok: false, error: v.error }, null, 2) + "\n");
    else stderr.write("Cannot check this URL: " + v.error + "\n");
    return 2;
  }
  const opts = { fetch: io.fetch || guardedFetch() };
  if (io.clock) opts.clock = io.clock;
  if (o.budgetMs) opts.budgetMs = o.budgetMs;
  let result;
  try {
    result = await runQuickCheck(v.url.href, opts);
  } catch (e) {
    stderr.write("The check could not be completed.\n");
    return 2;
  }
  if (o.json) stdout.write(JSON.stringify(result, null, 2) + "\n");
  else stdout.write(formatTable(result, useColor(o, stdout)));
  return exitCodeFor(result, o.warnOnly);
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url));
if (isMain) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => { process.exitCode = 2; });
}
