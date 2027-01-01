#!/usr/bin/env node
// GitHub Action entry point. Reads inputs from the environment, runs the check,
// writes the job summary and step outputs, and sets the exit code.
import fs from "node:fs";
import { validateTarget, runQuickCheck } from "../src/check.js";
import { guardedFetch } from "../src/guard.js";
import { checkedPageLink } from "../src/links.js";

const SITE = "https://patchcrawl.withgrokbot.workers.dev/quick-check";

const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function summaryMarkdown(result) {
  const lines = [];
  lines.push("## Indexing Quick Check: " + result.checked);
  lines.push("");
  lines.push("| # | Check | Result | Evidence | Fix |");
  lines.push("|---|---|---|---|---|");
  result.checks.forEach((c, i) => {
    const tag = c.status === "pass" ? "✅ Pass" : "❌ Problem";
    const fix = c.status === "pass" && c.fix === "No change needed." ? "" : c.fix;
    lines.push("| " + (i + 1) + " | " + cell(c.name) + " | " + tag + " | " + cell(c.evidence) + " | " + cell(fix) + " |");
  });
  lines.push("");
  const s = result.summary;
  lines.push("**" + s.pass + " of " + s.total + " checks passed, " + s.problem + " problem" + (s.problem === 1 ? "" : "s") + ".**");
  lines.push("");
  if (result.sitemapSample) {
    lines.push("Checked " + result.sitemapSample.checked + " of " + result.sitemapSample.total + " sitemap URLs.");
    lines.push("");
  }
  const browserLink = checkedPageLink(result, "action").replaceAll("(", "%28").replaceAll(")", "%29");
  lines.push("Check this page in your browser: [PatchCrawl free check](" + browserLink + ")");
  lines.push("");
  lines.push("_This checks live responses only. It does not read Google's index and makes no ranking promises._ Online version: [Indexing Quick Check](" + SITE + ")");
  return lines.join("\n") + "\n";
}

function append(file, text) {
  if (!file) return;
  try { fs.appendFileSync(file, text); } catch {}
}

function setOutput(name, value) {
  const v = String(value);
  if (v.includes("\n")) {
    const d = "iqc_" + Math.random().toString(36).slice(2);
    append(process.env.GITHUB_OUTPUT, name + "<<" + d + "\n" + v + "\n" + d + "\n");
  } else append(process.env.GITHUB_OUTPUT, name + "=" + v + "\n");
}

export function failOnProblem(value) {
  const v = String(value ?? "true").trim().toLowerCase();
  return !(v === "false" || v === "0" || v === "no");
}

export async function runAction(env = process.env, fetchImpl, clock) {
  const url = (env.IQC_URL || "").trim();
  const strict = failOnProblem(env.IQC_FAIL_ON_PROBLEM);
  const v = validateTarget(url);
  if (!v.ok) {
    append(env.GITHUB_STEP_SUMMARY, "## Indexing Quick Check\n\nCannot check this URL: " + cell(v.error) + "\n");
    console.log("::error::Cannot check this URL: " + v.error);
    return 2;
  }
  const result = await runQuickCheck(v.url.href, { fetch: fetchImpl || guardedFetch(), ...(clock ? { clock } : {}) });
  append(env.GITHUB_STEP_SUMMARY, summaryMarkdown(result));
  setOutput("problems", result.summary.problem);
  setOutput("passed", result.summary.pass);
  setOutput("result", JSON.stringify(result));
  for (const c of result.checks) {
    const line = c.name + ": " + c.evidence + (c.status === "problem" ? " Fix: " + c.fix : "");
    console.log((c.status === "pass" ? "PASS    " : "PROBLEM ") + line);
    if (c.status === "problem") console.log("::" + (strict ? "error" : "warning") + " title=" + c.name.replace(/[,:]/g, " ") + "::" + line.replace(/\r?\n/g, " "));
  }
  console.log("Check this page in your browser: " + checkedPageLink(result, "action"));
  console.log(result.summary.pass + " of " + result.summary.total + " checks passed, " + result.summary.problem + " problem(s).");
  if (result.summary.problem > 0 && strict) return 1;
  return 0;
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url));
if (isMain) {
  runAction().then((code) => { process.exitCode = code; }, (e) => { console.log("::error::The check could not be completed."); process.exitCode = 2; });
}
