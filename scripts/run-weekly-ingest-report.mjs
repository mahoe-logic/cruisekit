#!/usr/bin/env node
/**
 * Runs cruise-line ingest and staging-review jobs for scheduled automation.
 *
 * These jobs may write raw/staging/report files in the working tree, but this
 * script never promotes or publishes records. Individual provider/review
 * failures are collected as warnings so a single blocked supplier does not
 * hide the rest of the weekly signal.
 *
 * Default deny: only providers named in data/weekly-ingest-allowlist.json
 * are ingested or reviewed. Held providers are listed in the report, not run.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { splitProvidersByAccess } from "./lib/weekly-ingest-gate.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const reportDir = resolve(repoRoot, "data/reports");
const policyPath = resolve(repoRoot, "data/fare-verification-policy.json");
const allowlistPath = resolve(repoRoot, "data/weekly-ingest-allowlist.json");
const allProviders = [
  "azamara",
  "carnival",
  "holland-america",
  "msc",
  "norwegian",
  "princess",
  "royal-caribbean",
  "viking",
  "virgin-voyages",
];
const allReviews = [
  { provider: "azamara", command: "data:review:azamara" },
  { provider: "carnival", command: "data:review:carnival" },
  { provider: "holland-america", command: "data:review:holland-america" },
  { provider: "norwegian", command: "data:review:norwegian" },
  { provider: "princess", command: "data:review:princess" },
  { provider: "virgin-voyages", command: "data:review:virgin-voyages" },
];

function runProvider(provider) {
  return new Promise((resolveRun) => {
    const startedAt = new Date().toISOString();
    const child = spawn("pnpm", ["run", `data:ingest:${provider}`], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        CRUISEKIT_REPORT_ONLY: "1",
      },
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(text);
    });
    child.on("close", (code) => {
      resolveRun({
        provider,
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: code,
        ok: code === 0,
        stdoutTail: stdout.split("\n").slice(-40).join("\n"),
        stderrTail: stderr.split("\n").slice(-40).join("\n"),
      });
    });
  });
}

function runReview(review) {
  return new Promise((resolveRun) => {
    const startedAt = new Date().toISOString();
    const child = spawn("pnpm", ["run", review.command], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        CRUISEKIT_REPORT_ONLY: "1",
      },
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(text);
    });
    child.on("close", (code) => {
      resolveRun({
        provider: review.provider,
        command: review.command,
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: code,
        ok: code === 0,
        stdoutTail: stdout.split("\n").slice(-40).join("\n"),
        stderrTail: stderr.split("\n").slice(-40).join("\n"),
      });
    });
  });
}

async function main() {
  const policy = JSON.parse(await readFile(policyPath, "utf8"));
  const allowlist = JSON.parse(await readFile(allowlistPath, "utf8"));
  const { approved: providers, held } = splitProvidersByAccess(allProviders, allowlist, policy);
  const reviews = allReviews.filter((review) => providers.includes(review.provider));

  console.log(`Approved providers: ${providers.join(", ") || "none"}`);
  for (const entry of held) {
    console.log(`Held, not contacted: ${entry.provider} (${entry.access})`);
  }

  const results = [];
  for (const provider of providers) {
    console.log(`\n=== Weekly ingest: ${provider} ===`);
    results.push(await runProvider(provider));
  }

  const reviewResults = [];
  for (const review of reviews) {
    console.log(`\n=== Weekly staging review: ${review.provider} ===`);
    reviewResults.push(await runReview(review));
  }

  const failed = results.filter((result) => !result.ok);
  const failedReviews = reviewResults.filter((result) => !result.ok);
  const report = {
    generatedAt: new Date().toISOString(),
    mode: "weekly-ingest-and-review-report-only",
    providers,
    heldProviders: held,
    reviews: reviews.map((review) => review.provider),
    ok: failed.length === 0 && failedReviews.length === 0,
    failedProviders: failed.map((result) => result.provider),
    failedReviews: failedReviews.map((result) => result.provider),
    results,
    reviewResults,
  };

  const markdown = `# CruiseKit Weekly Ingest Report

Generated: ${report.generatedAt}

Mode: report-only. No staged records were promoted or published by this job.

${providers.length === 0 ? "**No provider is approved, so nothing was collected.**\n\n" : ""}## Held Providers (not contacted)

${held.length === 0 ? "- None" : held.map((entry) => `- ${entry.provider}: ${entry.access}. ${entry.reason}`).join("\n")}

## Ingest Summary

| Provider | Status | Exit |
| --- | --- | ---: |
${results.map((result) => `| ${result.provider} | ${result.ok ? "ok" : "warning"} | ${result.exitCode} |`).join("\n")}

## Staging Review Summary

| Provider | Status | Exit |
| --- | --- | ---: |
${reviewResults.map((result) => `| ${result.provider} | ${result.ok ? "ok" : "warning"} | ${result.exitCode} |`).join("\n")}

## Failed Or Blocked Providers

${failed.length === 0 ? "- None\n" : failed.map((result) => `- ${result.provider}`).join("\n") + "\n"}
## Failed Or Blocked Reviews

${failedReviews.length === 0 ? "- None\n" : failedReviews.map((result) => `- ${result.provider}`).join("\n") + "\n"}
`;

  await mkdir(reportDir, { recursive: true });
  const normalizedMarkdown = markdown.replace(/\n+$/, "\n");
  await Promise.all([
    writeFile(resolve(reportDir, "latest-weekly-ingest.json"), `${JSON.stringify(report, null, 2)}\n`),
    writeFile(resolve(reportDir, "latest-weekly-ingest.md"), normalizedMarkdown),
  ]);

  console.log(`Weekly ingest report: ${providers.length} provider(s) run, ${held.length} held, ${failed.length} provider warning(s), ${failedReviews.length} review warning(s).`);
  console.log("Report written to data/reports/latest-weekly-ingest.md");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
