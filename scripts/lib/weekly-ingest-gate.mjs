/**
 * Default-deny provider gate for the weekly ingest job.
 *
 * A provider is contacted only when data/fare-verification-policy.json records
 * `access: "approved"` and a reviewed `contractVersion`, the same rule
 * fare-verification.mjs applies to quotes. Anything else is held, including
 * "review-required", unknown values and providers with no policy entry.
 */
export function splitProvidersByAccess(providers, policy) {
  const entries = policy?.providers;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("Fare verification policy has no providers map; refusing to run weekly ingest.");
  }

  const approved = [];
  const held = [];
  for (const provider of providers) {
    const entry = Object.hasOwn(entries, provider) ? entries[provider] : null;
    const hasContract = typeof entry?.contractVersion === "string" && entry.contractVersion.trim() !== "";
    if (entry?.access === "approved" && hasContract) {
      approved.push(provider);
      continue;
    }
    held.push({
      provider,
      access: entry?.access ?? "missing",
      reason: entry?.access === "approved"
        ? "Approved access has no reviewed contractVersion."
        : entry?.reason ?? "No policy entry.",
    });
  }
  return { approved, held };
}
