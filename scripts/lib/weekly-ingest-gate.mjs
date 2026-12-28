/**
 * Default-deny provider gate for the weekly ingest job.
 *
 * A provider is contacted only when data/weekly-ingest-allowlist.json names it
 * and data/fare-verification-policy.json does not mark it "blocked". The
 * allowlist is separate from the policy because approving a source for
 * report-only ingest does not approve its fares for the verification ledger.
 */
export function splitProvidersByAccess(allProviders, allowlist, policy) {
  if (allowlist?.schemaVersion !== 1 || !Array.isArray(allowlist.approved)) {
    throw new Error("Invalid weekly ingest allowlist; refusing to run.");
  }
  const entries = policy?.providers;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("Fare verification policy has no providers map; refusing to run.");
  }
  const allowed = new Set();
  for (const entry of allowlist.approved) {
    if (!allProviders.includes(entry?.provider)) {
      throw new Error(`Unknown provider in weekly ingest allowlist: ${entry?.provider}`);
    }
    if (typeof entry.source !== "string" || entry.source.trim() === "") {
      throw new Error(`Weekly ingest allowlist entry has no approval source: ${entry.provider}`);
    }
    allowed.add(entry.provider);
  }

  const approved = [];
  const held = [];
  for (const provider of allProviders) {
    const access = entries[provider]?.access ?? "missing";
    if (allowed.has(provider) && access !== "blocked" && access !== "missing") {
      approved.push(provider);
    } else {
      held.push({ provider, access, reason: entries[provider]?.reason ?? "No policy entry." });
    }
  }
  return { approved, held };
}
