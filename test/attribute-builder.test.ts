import assert from "node:assert/strict";
import { buildObviousOzonAttributes } from "../src/modules/marketplaces/ozon/attribute-builder.js";
import type { NormalizedProduct } from "../src/domain/product.js";

const product: NormalizedProduct = {
  sourceMarketplace: "wildberries",
  externalId: "wb-1",
  vendorCode: "ART-1",
  title: "Basic t-shirt",
  description: "Cotton t-shirt for everyday wear",
  brand: "BrandX",
  images: [],
  attributes: [
    { key: "Color", value: "Black" },
    { key: "Material", value: "Cotton 95%" }
  ],
  raw: {}
};

const basicResult = await buildObviousOzonAttributes(product, [
  { id: 1, name: "annotation", is_required: true },
  { id: 2, name: "Color", is_required: true },
  { id: 3, name: "Brand", is_required: false }
]);

assert.equal(basicResult.missingRequired.length, 0);
assert.deepEqual(basicResult.values, [
  { id: 1, values: [{ value: "Cotton t-shirt for everyday wear" }] },
  { id: 2, values: [{ value: "Black" }] },
  { id: 3, values: [{ value: "BrandX" }] }
]);

const dictionaryResult = await buildObviousOzonAttributes(
  product,
  [{ id: 4, name: "Color", is_required: true, dictionary_id: 77 }],
  {
    resolveDictionaryValues: async () => [
      { id: 11, value: "White" },
      { id: 12, value: "Black" }
    ]
  }
);

assert.equal(dictionaryResult.missingRequired.length, 0);
assert.deepEqual(dictionaryResult.values, [
  {
    id: 4,
    values: [{ value: "Black", dictionary_value_id: 12 }]
  }
]);

const slowDictionaryResult = await buildObviousOzonAttributes(
  product,
  [{ id: 8, name: "Color", is_required: true, dictionary_id: 99 }],
  {
    resolveDictionaryValues: async () => {
      throw new Error("dictionary lookup failed");
    }
  }
);

assert.deepEqual(slowDictionaryResult.missingRequired, ["Color"]);
assert.deepEqual(slowDictionaryResult.values, []);

const normalizedDictionaryMatchResult = await buildObviousOzonAttributes(
  {
    ...product,
    attributes: [{ key: "Color", value: "Black-matte" }]
  },
  [{ id: 9, name: "Color", is_required: true, dictionary_id: 100 }],
  {
    resolveDictionaryValues: async () => [{ id: 44, value: "black matte" }]
  }
);

assert.equal(normalizedDictionaryMatchResult.missingRequired.length, 0);
assert.deepEqual(normalizedDictionaryMatchResult.values, [
  {
    id: 9,
    values: [{ value: "black matte", dictionary_value_id: 44 }]
  }
]);

const dictionaryManualOverrideResult = await buildObviousOzonAttributes(
  {
    ...product,
    attributes: []
  },
  [{ id: 10, name: "Color", is_required: true, dictionary_id: 101 }],
  {
    manualOverrides: {
      color: ["GOLD-TONE"]
    },
    resolveDictionaryValues: async () => [{ id: 45, value: "gold tone" }]
  }
);

assert.equal(dictionaryManualOverrideResult.missingRequired.length, 0);
assert.deepEqual(dictionaryManualOverrideResult.values, [
  {
    id: 10,
    values: [{ value: "gold tone", dictionary_value_id: 45 }]
  }
]);

console.log("attribute builder smoke test passed");
