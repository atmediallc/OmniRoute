/** Native Jev receives catalog rates, not a fabricated cost for the next request. */
type CatalogCandidate = {
  pricingSource?: "catalog" | "unknown";
  catalogPricing?: { input: number; output?: number };
};

function validRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function range(low: number, high: number): string {
  const format = (value: number) => "$" + Number(value.toPrecision(4));
  return low === high ? format(low) : `${format(low)}–${format(high)}`;
}

/** Aggregate in one pass, with constant auxiliary space even for large pools.
 * A shared model's minimum rate is not a promise of the actual charge. */
export function describeNativeCatalogRates(candidates: readonly CatalogCandidate[]): string {
  const incomplete = "catalog input/output rates incomplete; actual price not established";
  if (!candidates.length) return incomplete;
  let inputLow = Infinity;
  let inputHigh = 0;
  let outputLow = Infinity;
  let outputHigh = 0;
  let outputKnown = true;
  for (const candidate of candidates) {
    const input = candidate.catalogPricing?.input;
    if (candidate.pricingSource !== "catalog" || !validRate(input)) return incomplete;
    inputLow = Math.min(inputLow, input);
    inputHigh = Math.max(inputHigh, input);
    const output = candidate.catalogPricing?.output;
    if (!validRate(output)) outputKnown = false;
    else {
      outputLow = Math.min(outputLow, output);
      outputHigh = Math.max(outputHigh, output);
    }
  }
  const output = outputKnown
    ? `${range(outputLow, outputHigh)} per 1M output tokens`
    : "output rate incomplete";
  return `catalog ${range(inputLow, inputHigh)} per 1M uncached input tokens; ${output}`;
}
