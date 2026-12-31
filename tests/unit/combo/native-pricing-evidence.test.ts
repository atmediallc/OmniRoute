import test from "node:test";
import assert from "node:assert/strict";
import { describeNativeCatalogRates } from "../../../open-sse/services/decision/nativePricingEvidence.ts";

test("native prices separate input and output rather than assuming a blend", () => {
  assert.equal(describeNativeCatalogRates([
    { pricingSource: "catalog", catalogPricing: { input: 2, output: 15 } },
  ]), "catalog $2 per 1M uncached input tokens; $15 per 1M output tokens");
});

test("multi-provider prices disclose a range instead of promising the cheapest account", () => {
  assert.equal(describeNativeCatalogRates([
    { pricingSource: "catalog", catalogPricing: { input: 1, output: 5 } },
    { pricingSource: "catalog", catalogPricing: { input: 3, output: 20 } },
  ]), "catalog $1–$3 per 1M uncached input tokens; $5–$20 per 1M output tokens");
});

test("missing and invalid rates are not converted into zero-priced routes", () => {
  for (const candidate of [
    { pricingSource: "unknown" as const, catalogPricing: { input: 0, output: 0 } },
    { pricingSource: "catalog" as const, catalogPricing: { input: Number.NaN, output: 5 } },
    { pricingSource: "catalog" as const, catalogPricing: { input: -1, output: 5 } },
    { pricingSource: "catalog" as const },
  ]) {
    assert.match(describeNativeCatalogRates([candidate]), /rates incomplete/);
  }
  assert.match(describeNativeCatalogRates([
    { pricingSource: "catalog", catalogPricing: { input: 0 } },
  ]), /\$0 per 1M uncached input tokens; output rate incomplete/);
});


test("large account pools aggregate rates without spread or temporary arrays", () => {
  const candidate = { pricingSource: "catalog" as const, catalogPricing: { input: 1, output: 2 } };
  const pool = Array.from({ length: 200000 }, () => candidate);
  pool.push({ pricingSource: "catalog", catalogPricing: { input: 4, output: 8 } });
  assert.equal(describeNativeCatalogRates(pool), "catalog $1–$4 per 1M uncached input tokens; $2–$8 per 1M output tokens");
});
