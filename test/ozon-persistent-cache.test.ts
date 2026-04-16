import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { OzonAdapter } from "../src/modules/marketplaces/ozon/ozon-client.js";

const cachePath = "./data/test-ozon-lookup-cache.json";
await rm(cachePath, { force: true });

const originalFetch = globalThis.fetch;
let requestCount = 0;

globalThis.fetch = (async () => {
  requestCount += 1;

  return new Response(
    JSON.stringify({
      result: [{ id: 12, value: "Черный" }]
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json"
      }
    }
  );
}) as typeof fetch;

const firstAdapter = new OzonAdapter({
  apiBaseUrl: "https://api-seller.ozon.ru",
  clientId: "client",
  apiKey: "key",
  lookupCachePath: cachePath,
  dictionaryCacheTtlMs: 60_000
});

const secondAdapter = new OzonAdapter({
  apiBaseUrl: "https://api-seller.ozon.ru",
  clientId: "client",
  apiKey: "key",
  lookupCachePath: cachePath,
  dictionaryCacheTtlMs: 60_000
});

const first = await firstAdapter.getAttributeDictionaryValues({
  categoryId: 100,
  attributeId: 77
});

const second = await secondAdapter.getAttributeDictionaryValues({
  categoryId: 100,
  attributeId: 77
});

globalThis.fetch = originalFetch;

assert.equal(requestCount, 1);
assert.deepEqual(first, [{ id: 12, value: "Черный" }]);
assert.deepEqual(second, [{ id: 12, value: "Черный" }]);

await rm(cachePath, { force: true });

console.log("ozon persistent cache smoke test passed");
