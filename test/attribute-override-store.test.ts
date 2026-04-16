import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { AttributeOverrideStore } from "../src/modules/mapping/attribute-override-store.js";
import { buildObviousOzonAttributes } from "../src/modules/marketplaces/ozon/attribute-builder.js";
import type { NormalizedProduct } from "../src/domain/product.js";

const path = "./data/test-attribute-overrides.json";
await rm(path, { force: true });

const store = new AttributeOverrideStore(path);
await store.upsert({
  externalId: "wb-1",
  attributeName: "Бренд",
  values: ["ManualBrand"],
  updatedAt: new Date().toISOString()
});

const overrides = await store.listForExternalId("wb-1");

const product: NormalizedProduct = {
  sourceMarketplace: "wildberries",
  externalId: "wb-1",
  title: "Тест",
  images: [],
  attributes: [],
  raw: {}
};

const built = await buildObviousOzonAttributes(
  product,
  [{ id: 1, name: "Бренд", is_required: true }],
  {
    manualOverrides: Object.fromEntries(
      overrides.map((item) => [item.attributeName.toLowerCase(), item.values])
    )
  }
);

assert.equal(built.missingRequired.length, 0);
assert.deepEqual(built.values, [{ id: 1, values: [{ value: "ManualBrand" }] }]);

await rm(path, { force: true });

console.log("attribute override store smoke test passed");
