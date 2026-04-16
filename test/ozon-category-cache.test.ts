import assert from "node:assert/strict";
import { OzonAdapter } from "../src/modules/marketplaces/ozon/ozon-client.js";

const originalFetch = globalThis.fetch;

{
  let requestCount = 0;
  const adapter = new OzonAdapter({
    apiBaseUrl: "https://api-seller.ozon.ru",
    clientId: "client",
    apiKey: "key",
    dictionaryCacheTtlMs: 60_000
  });

  globalThis.fetch = (async () => {
    requestCount += 1;

    return new Response(
      JSON.stringify({
        result: [
          {
            category_id: 10,
            title: "Одежда",
            children: [{ category_id: 11, title: "Футболки" }]
          }
        ]
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json"
        }
      }
    );
  }) as typeof fetch;

  const first = await adapter.getCategoryTree();
  const second = await adapter.getCategoryTree();

  assert.equal(requestCount, 1);
  assert.deepEqual(first, [
    {
      id: 11,
      name: "Футболки",
      path: ["Одежда", "Футболки"],
      descriptionCategoryId: undefined
    }
  ]);
  assert.deepEqual(second, [
    {
      id: 11,
      name: "Футболки",
      path: ["Одежда", "Футболки"],
      descriptionCategoryId: undefined
    }
  ]);
}

{
  let requestCount = 0;
  const adapter = new OzonAdapter({
    apiBaseUrl: "https://api-seller.ozon.ru",
    clientId: "client",
    apiKey: "key",
    dictionaryCacheTtlMs: 60_000
  });

  globalThis.fetch = (async () => {
    requestCount += 1;

    return new Response(
      JSON.stringify({
        result: [{ id: 77, name: "Цвет", is_required: true, dictionary_id: 55 }]
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json"
        }
      }
    );
  }) as typeof fetch;

  const first = await adapter.getCategoryAttributes({ categoryId: 100 });
  const second = await adapter.getCategoryAttributes({ categoryId: 100 });

  assert.equal(requestCount, 1);
  assert.deepEqual(first, [{ id: 77, name: "Цвет", is_required: true, dictionary_id: 55 }]);
  assert.deepEqual(second, [{ id: 77, name: "Цвет", is_required: true, dictionary_id: 55 }]);
}

globalThis.fetch = originalFetch;

console.log("ozon category cache smoke test passed");
