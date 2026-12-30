/** Native Jev receives catalog rates, not a fabricated cost for the next request. */
type CatalogCandidate = {
  pricingSource?: "catalog" | "unknown";
  catalogPricing?: { input: number; output?: number };
};

function validRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function range(values: readonly number[]): string {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const format = (value: number) => "$" + Number(value.toPrecision(4));
  return low === high ? format(low) : `${format(low)}–${format(high)}`;
}

/** One model may be served by several eligible routes. Never promise the minimum
 * as the actual charge or treat a missing tariff as free. Output and cache
 * consumption are not predicted from the input length. */
export function describeNativeCatalogRates(candidates: readonly CatalogCandidate[]): string {
  if (
    !candidates.length ||
    candidates.some((candidate) =>
      candidate.pricingSource !== "catalog" || !validRate(candidate.catalogPricing?.input)
    )
  ) {
    return "catalog input/output rates incomplete; actual price not established";
  }
  const inputRates = candidates.map((candidate) => candidate.catalogPricing!.input);
  const outputRates = candidates.map((candidate) => candidate.catalogPricing?.output);
  const output = outputRates.every(validRate)
    ? `${range(outputRates)} per 1M output tokens`
    : "output rate incomplete";
  return `catalog ${range(inputRates)} per 1M uncached input tokens; ${output}`;
}
