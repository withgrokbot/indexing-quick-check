import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, formatTable, exitCodeFor } from "../bin/cli.js";
import { guardedFetch, isPrivateAddress, isBenchmarkAddress } from "../src/guard.js";
import { summaryMarkdown, failOnProblem } from "../bin/action.js";
import { runQuickCheck as actualRunQuickCheck } from "../src/check.js";
import { fakeClock } from "../test-helpers/fake-clock.js";

const runQuickCheck = (url, opts = {}) => {
  const clock = fakeClock();
  return clock.run(() => actualRunQuickCheck(url, { ...opts, clock }));
};
import { mockFetch, goodRoutes } from "../test-helpers/fixtures.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "bin", "cli.js");
const run = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ...env } });

test("cli: --help and --version exit 0", () => {
  const h = run(["--help"]);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /--json/);
  assert.match(h.stdout, /--warn-only/);
  const v = run(["--version"]);
  assert.equal(v.status, 0);
  assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test("cli: argument parsing", () => {
  assert.equal(parseArgs(["https://a.com", "--json"]).json, true);
  assert.equal(parseArgs(["--warn-only", "a.com"]).url, "a.com");
  assert.equal(parseArgs(["--budget=5000"]).budgetMs, 5000);
  assert.match(parseArgs(["--budget", "10"]).error, /budget/);
  assert.match(parseArgs(["--bogus"]).error, /Unknown option/);
  assert.match(parseArgs(["a.com", "b.com"]).error, /Only one URL/);
});

test("cli: missing URL, unknown option and blocked targets exit 2", () => {
  assert.equal(run([]).status, 2);
  assert.equal(run(["--bogus"]).status, 2);
  for (const bad of ["http://localhost/", "http://127.0.0.1/", "http://192.168.0.1/", "http://[::1]/", "ftp://example.com/"]) {
    const r = run([bad]);
    assert.equal(r.status, 2, bad);
    assert.match(r.stderr, /Cannot check this URL/);
  }
  const j = run(["http://127.0.0.1/", "--json"]);
  assert.equal(j.status, 2);
  assert.equal(JSON.parse(j.stdout).ok, false);
});

test("cli: table output and exit codes", async () => {
  const ok = await runQuickCheck("https://good.example/", { fetch: mockFetch(goodRoutes) });
  const text = formatTable(ok, false);
  assert.match(text, /PASS/);
  assert.match(text, /6 of 6 checks passed/);
  assert.ok(!text.includes("\x1b["));
  assert.equal(exitCodeFor(ok, false), 0);
  const bad = { ...ok, summary: { pass: 4, problem: 2, total: 6 } };
  assert.equal(exitCodeFor(bad, false), 1);
  assert.equal(exitCodeFor(bad, true), 0);
  assert.match(formatTable(ok, true), /\x1b\[32m/);
});

test("guard: private address detection", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1"]) assert.equal(isPrivateAddress(a, 4), true, a);
  for (const a of ["::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) assert.equal(isPrivateAddress(a, 6), true, a);
  assert.equal(isPrivateAddress("8.8.8.8", 4), false);
  assert.equal(isPrivateAddress("2606:4700::1111", 6), false);
  assert.equal(isBenchmarkAddress("198.18.0.5"), true);
  assert.equal(isBenchmarkAddress("8.8.8.8"), false);
});

test("guard: refuses hosts that resolve to private addresses, allows public ones", async () => {
  const calls = [];
  const base = async (url) => { calls.push(url); return new Response("ok"); };
  const table = {
    "internal.example": [{ address: "10.0.0.7", family: 4 }],
    "mixed.example": [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }],
    "v6.example": [{ address: "fd12::1", family: 6 }],
    "public.example": [{ address: "8.8.8.8", family: 4 }],
  };
  const f = guardedFetch(base, async (h) => { if (!table[h]) throw new Error("nxdomain"); return table[h]; }, async () => null);
  for (const h of ["internal.example", "mixed.example", "v6.example", "missing.example"]) {
    await assert.rejects(f("https://" + h + "/"), undefined, h);
  }
  assert.equal(calls.length, 0);
  const r = await f("https://public.example/");
  assert.equal(await r.text(), "ok");
  assert.deepEqual(calls, ["https://public.example/"]);
});

test("guard: benchmark-range stand-in answers are re-checked with public DNS", async () => {
  const calls = [];
  const base = async (url) => { calls.push(url); return new Response("ok"); };
  const local = async () => [{ address: "198.18.0.9", family: 4 }];
  const ok = guardedFetch(base, local, async () => [{ address: "1.1.1.1", family: 4 }]);
  await ok("https://standin.example/");
  assert.equal(calls.length, 1);
  const bad = guardedFetch(base, local, async () => [{ address: "192.168.1.5", family: 4 }]);
  await assert.rejects(bad("https://standin2.example/"));
  const unknown = guardedFetch(base, local, async () => null);
  await assert.rejects(unknown("https://standin3.example/"));
  assert.equal(calls.length, 1);
});

test("action: summary markdown lists every check and escapes pipes", async () => {
  const r = await runQuickCheck("https://good.example/", { fetch: mockFetch(goodRoutes) });
  r.checks[0].evidence = "a | b";
  const md = summaryMarkdown(r);
  assert.match(md, /^## Indexing Quick Check: https:\/\/good\.example\//);
  assert.equal(md.split("\n").filter((l) => /^\| \d/.test(l)).length, 6);
  assert.match(md, /a \\\| b/);
  assert.match(md, /does not read Google's index/);
});

test("action: fail-on-problem parsing", () => {
  for (const v of [undefined, "true", "TRUE", ""]) assert.equal(failOnProblem(v), true, String(v));
  for (const v of ["false", "False", "0", "no"]) assert.equal(failOnProblem(v), false, v);
});

test("action: invalid URL writes a summary and exits 2", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iqc-"));
  const sum = path.join(dir, "summary.md");
  const r = spawnSync(process.execPath, [path.join(root, "bin", "action.js")], { encoding: "utf8", env: { ...process.env, IQC_URL: "http://localhost/", GITHUB_STEP_SUMMARY: sum } });
  assert.equal(r.status, 2);
  assert.match(fs.readFileSync(sum, "utf8"), /Cannot check this URL/);
});

test("package: bin entry exists and is executable, no runtime dependencies", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.bin["indexing-quick-check"], "bin/cli.js");
  assert.equal(pkg.dependencies, undefined);
  assert.ok(fs.statSync(cli).mode & 0o111, "bin is executable");
  assert.match(fs.readFileSync(cli, "utf8"), /^#!\/usr\/bin\/env node/);
  const action = fs.readFileSync(path.join(root, "action.yml"), "utf8");
  assert.match(action, /using: "composite"/);
  assert.match(action, /fail-on-problem:/);
});
