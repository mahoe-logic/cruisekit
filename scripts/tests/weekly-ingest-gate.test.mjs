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
async function runWeekly(t, policyText) {
  const dir = await mkdtemp(resolve(tmpdir(), "weekly-gate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(resolve(dir, "scripts/lib"), { recursive: true });
  await mkdir(resolve(dir, "data"));
  await mkdir(resolve(dir, "bin"));
  for (const file of ["scripts/run-weekly-ingest-report.mjs", "scripts/lib/weekly-ingest-gate.mjs"]) {
    await cp(resolve(root, file), resolve(dir, file));
  }
  await writeFile(resolve(dir, "data/fare-verification-policy.json"), policyText);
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

test("only approved access with a contract version passes the gate", () => {
  const { approved, held } = splitProvidersByAccess(
    ["ok", "no-contract", "blank-contract", "review", "blocked", "typo", "absent", "toString"],
    {
      providers: {
        ok: { access: "approved", contractVersion: "v1" },
        "no-contract": { access: "approved", contractVersion: null },
        "blank-contract": { access: "approved", contractVersion: " " },
        review: { access: "review-required", contractVersion: "v1" },
        blocked: { access: "blocked", contractVersion: "v1" },
        typo: { access: "Approved", contractVersion: "v1" },
      },
    },
  );
  assert.deepEqual(approved, ["ok"]);
  assert.deepEqual(held.map((entry) => entry.provider), ["no-contract", "blank-contract", "review", "blocked", "typo", "absent", "toString"]);
  assert.equal(held.find((entry) => entry.provider === "absent").access, "missing");
  for (const bad of [null, {}, { providers: [] }]) assert.throws(() => splitProvidersByAccess(["ok"], bad));
});

test("weekly runner starts nothing for providers the recorded policy does not approve", async (t) => {
  const policyText = await read("data/fare-verification-policy.json");
  const approved = Object.entries(JSON.parse(policyText).providers)
    .filter(([, entry]) => entry.access === "approved" && entry.contractVersion)
    .map(([provider]) => provider);
  const { run, calls, report } = await runWeekly(t, policyText);
  assert.equal(run.status, 0, run.stderr);
  const contacted = new Set(calls.map((call) => call.split(":").at(-1)));
  assert.deepEqual([...contacted].sort(), approved.sort());
  const json = JSON.parse(await report("json"));
  assert.equal(json.providers.length + json.heldProviders.length, 9);
  if (approved.length === 0) assert.match(await report("md"), /No provider is approved, so nothing was collected/);
});

test("weekly runner ingests and reviews only the approved provider", async (t) => {
  const policy = JSON.parse(await read("data/fare-verification-policy.json"));
  for (const entry of Object.values(policy.providers)) Object.assign(entry, { access: "review-required", contractVersion: null });
  Object.assign(policy.providers.azamara, { access: "approved", contractVersion: "synthetic-v1" });
  const { run, calls, report } = await runWeekly(t, JSON.stringify(policy));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(calls, ["run data:ingest:azamara", "run data:review:azamara"]);
  assert.equal(JSON.parse(await report("json")).heldProviders.length, 8);
});

test("weekly runner stops before any provider when the policy is unreadable", async (t) => {
  for (const text of ["not json", "{}"]) {
    const { run, calls } = await runWeekly(t, text);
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
