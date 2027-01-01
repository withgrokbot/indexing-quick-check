import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { trackedQuickCheckLink, checkedPageLink } from "../src/links.js";
import { formatTable, main } from "../bin/cli.js";
import { summaryMarkdown, runAction } from "../bin/action.js";
import { runQuickCheck as actualRunQuickCheck } from "../src/check.js";
import { fakeClock } from "../test-helpers/fake-clock.js";
import { mockFetch, goodRoutes } from "../test-helpers/fixtures.js";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const BASE = "https://patchcrawl.withgrokbot.workers.dev/quick-check";

test("tracked links fully encode the URL and preserve each source tag", () => {
  const targets = [
    "https://example.com/",
    "https://example.com/a?b=1&c=2&src=other#part",
    "https://example.com/caf%C3%A9?q=hello world+plus%20&x=1",
    "https://example.com/日本語?q=✓",
  ];
  for (const src of ["readme", "cli", "action", "embed"]) {
    for (const target of targets) {
      const link = trackedQuickCheckLink(target, src);
      assert.equal(link, BASE + "?url=" + encodeURIComponent(target) + "&src=" + src);
      const u = new URL(link);
      assert.equal(u.searchParams.get("url"), target);
      assert.deepEqual(u.searchParams.getAll("src"), [src]);
      assert.equal(u.hash, "");
    }
  }
  assert.throws(() => trackedQuickCheckLink("https://example.com/", "unknown"));
});

test("CLI and Action print tracked links without exposing query strings", async () => {
  const clock = fakeClock();
  const r = await clock.run(() => actualRunQuickCheck("https://good.example/?secret=abc", { fetch: mockFetch(goodRoutes), clock }));
  const cli = "Check this page in your browser: " + BASE + "?url=https%3A%2F%2Fgood.example%2F&src=cli";
  assert.ok(formatTable(r, false).includes(cli));
  assert.ok(!formatTable(r, false).includes("secret"));
  const action = BASE + "?url=https%3A%2F%2Fgood.example%2F&src=action";
  assert.ok(summaryMarkdown(r).includes("[PatchCrawl free check](" + action + ")"));
  assert.ok(!summaryMarkdown(r).includes("secret"));

  let output = "";
  const c1 = fakeClock();
  await c1.run(() => main(["https://good.example/a"], {
    fetch: mockFetch(goodRoutes), clock: c1,
    stdout: { write(s) { output += s; } }, stderr: { write() {} },
  }));
  assert.ok(output.includes(BASE + "?url=https%3A%2F%2Fgood.example%2Fa&src=cli"));

  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    const c2 = fakeClock();
    await c2.run(() => runAction({ IQC_URL: "https://good.example/", IQC_FAIL_ON_PROBLEM: "false" }, mockFetch(goodRoutes), c2));
  } finally { console.log = original; }
  assert.ok(logs.includes("Check this page in your browser: " + action));
});

test("README links and embed preview use the expected source tags", () => {
  const readme = read("README.md");
  const prefix = BASE + "?url=";
  const links = readme.split(prefix).slice(1).map((tail) => new URL(prefix + tail.split("\n")[0].split(")")[0].trim()));
  assert.ok(links.length >= 2);
  for (const u of links) {
    assert.equal(u.searchParams.get("url"), "https://example.com/");
    assert.equal(u.searchParams.get("src"), "readme");
  }
  const embed = read("distribution/embed-form.html");
  assert.ok(embed.includes('<form action="' + BASE + '" method="get"'));
  assert.ok(embed.includes('name="url"'));
  assert.ok(embed.includes('<input type="hidden" name="src" value="embed">'));
  assert.ok(!embed.includes("<script"));
  const preview = read("distribution/embed-preview.html");
  assert.ok(preview.includes(embed));
  assert.ok(preview.includes(embed.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")));
  assert.ok(!preview.includes("<script"));
  assert.equal(checkedPageLink({ checked: "not a url" }, "cli"), BASE + "?src=cli");
});
