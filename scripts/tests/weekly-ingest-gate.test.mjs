import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { splitProvidersByAccess } from "../lib/weekly-ingest-gate.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => readFile(resolve(root, file), "utf8");

/** Runs the real runner in a temp repo with a fake pnpm that only logs its arguments. */
async function runWeekly(t, allowlistText, policyText) {
  const dir = await mkdtemp(resolve(tmpdir(), "weekly-gate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(resolve(dir, "scripts/lib"), { recursive: true });
  await mkdir(resolve(dir, "data"));
  await mkdir(resolve(dir, "bin"));
  for (const file of ["scripts/run-weekly-ingest-report.mjs", "scripts/lib/weekly-ingest-gate.mjs"]) {
    await cp(resolve(root, file), resolve(dir, file));
  }
  await writeFile(resolve(dir, "data/fare-verification-policy.json"), policyText);
  await writeFile(resolve(dir, "data/weekly-ingest-allowlist.json"), allowlistText);
  const log = resolve(dir, "calls.log");
  await writeFile(log, "");
  await writeFile(resolve(dir, "bin/pnpm"), '#!/bin/sh\necho "$*" >> "$CALL_LOG"\n');
  await chmod(resolve(dir, "bin/pnpm"), 0o755);
  const run = spawnSync(process.execPath, [resolve(dir, "scripts/run-weekly-ingest-report.mjs")], {
    encoding: "utf8",
    env: { ...process.env, CALL_LOG: log, PATH: `${resolve(dir, "bin")}${delimiter}${process.env.PATH}` },
  });
  const calls = (await readFile(log, "utf8")).split("\n").filter(Boolean);
  const report = async (ext) => readFile(resolve(dir, `data/reports/latest-weekly-ingest.${ext}`), "utf8");
  return { run, calls, report };
}

const policyFile = "data/fare-verification-policy.json";
const allowlistFile = "data/weekly-ingest-allowlist.json";
const allow = (...providers) => ({ schemaVersion: 1, approved: providers.map((provider) => ({ provider, source: "synthetic" })) });

test("a provider passes only when allowlisted and not blocked by policy", () => {
  const policy = { providers: { listed: { access: "review-required" }, blocked: { access: "blocked" }, unlisted: { access: "approved" } } };
  const all = ["listed", "blocked", "unlisted", "no-policy"];
  const { approved, held } = splitProvidersByAccess(all, allow("listed", "blocked", "no-policy"), policy);
  assert.deepEqual(approved, ["listed"]);
  assert.deepEqual(held.map((entry) => entry.provider), ["blocked", "unlisted", "no-policy"]);
  assert.deepEqual(splitProvidersByAccess(all, allow(), policy).approved, []);

  const noSource = { schemaVersion: 1, approved: [{ provider: "listed" }] };
  for (const bad of [null, {}, { schemaVersion: 1, approved: "listed" }, allow("typo"), noSource]) {
    assert.throws(() => splitProvidersByAccess(all, bad, policy));
  }
  assert.throws(() => splitProvidersByAccess(all, allow("listed"), {}));
});

test("recorded allowlist starts Carnival and nothing else", async (t) => {
  const { run, calls, report } = await runWeekly(t, await read(allowlistFile), await read(policyFile));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(calls, ["run data:ingest:carnival", "run data:review:carnival"]);
  const json = JSON.parse(await report("json"));
  assert.deepEqual(json.providers, ["carnival"]);
  assert.equal(json.heldProviders.length, 8);
});

test("empty allowlist starts nothing and says so", async (t) => {
  const { run, calls, report } = await runWeekly(t, JSON.stringify(allow()), await read(policyFile));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(calls, []);
  assert.match(await report("md"), /No provider is approved, so nothing was collected/);
});

test("weekly runner stops before any provider when either file is unusable", async (t) => {
  const policy = await read(policyFile);
  const allowlist = await read(allowlistFile);
  for (const [a, p] of [["not json", policy], ["{}", policy], [allowlist, "not json"], [allowlist, "{}"]]) {
    const { run, calls } = await runWeekly(t, a, p);
    assert.notEqual(run.status, 0);
    assert.deepEqual(calls, []);
  }
});

test("weekly-ingest shares the smoke-tested runner", async () => {
  const automation = await read(".github/workflows/data-automation.yml");
  const weekly = automation.split("\n  weekly-ingest:\n")[1].split(/\n  [a-z-]+:\n/)[0];
  assert.match(weekly, /^ {4}runs-on: ubuntu-24\.04$/m);
  assert.match(await read(".github/workflows/playwright-smoke.yml"), /^ {4}runs-on: ubuntu-24\.04$/m);
});
