import assert from "node:assert/strict";
import { OzonAdapter } from "../src/modules/marketplaces/ozon/ozon-client.js";

let requestCount = 0;

const adapter = new OzonAdapter({
  apiBaseUrl: "https://api-seller.ozon.ru",
  clientId: "client",
  apiKey: "key",
  dictionaryCacheTtlMs: 60_000
});

const originalFetch = globalThis.fetch;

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

const first = await adapter.getAttributeDictionaryValues({
  categoryId: 100,
  attributeId: 77
});

const second = await adapter.getAttributeDictionaryValues({
  categoryId: 100,
  attributeId: 77
});

globalThis.fetch = originalFetch;

assert.equal(requestCount, 1);
assert.deepEqual(first, [{ id: 12, value: "Черный" }]);
assert.deepEqual(second, [{ id: 12, value: "Черный" }]);

console.log("ozon dictionary cache smoke test passed");
