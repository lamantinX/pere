import assert from "node:assert/strict";
import { WildberriesAdapter } from "../src/modules/marketplaces/wildberries/wb-client.js";

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);

  if (url.includes("/content/v2/get/cards/list")) {
    return new Response(
      JSON.stringify({
        cards: [
          {
            nmID: 921960801,
            vendorCode: "LOTOS_GREEN",
            title: "Лотос кристаллический зеленый премиум, 4.8х8.5 см",
            subjectName: "Фигурки и статуэтки",
            subjectID: 236,
            createdAt: "2026-03-29T08:15:29.94699Z",
            updatedAt: "2026-03-29T09:31:40.345262Z",
            dimensions: {
              width: 4.8,
              height: 8.5,
              length: 4.8,
              weightBrutto: 0.14
            },
            sizes: [
              {
                skus: ["1234567890"]
              }
            ]
          }
        ],
        cursor: {
          total: 1
        }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  if (url.includes("/api/v2/list/goods/filter")) {
    assert.equal(init?.method, "POST");

    return new Response(
      JSON.stringify({
        data: {
          listGoods: [
            {
              nmID: 921960801,
              currencyIsoCode4217: "RUB",
              sizes: [
                {
                  price: 990,
                  discountedPrice: 790
                }
              ]
            }
          ]
        },
        error: false,
        errorText: ""
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  if (url.includes("https://card.wb.ru/cards/v4/detail")) {
    return new Response(
      JSON.stringify({
        products: [
          {
            id: 921960801,
            salePriceU: 79000,
            priceU: 99000,
            sizes: [
              {
                price: {
                  product: 79000,
                  basic: 99000
                }
              }
            ]
          }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  throw new Error(`Unexpected fetch URL in test: ${url}`);
}) as typeof globalThis.fetch;

const adapter = new WildberriesAdapter({
  apiBaseUrl: "https://content-api.wildberries.ru",
  pricesApiBaseUrl: "https://discounts-prices-api.wildberries.ru",
  apiToken: "test-token"
});

const products = await adapter.listProducts({ limit: 1 });
const normalized = adapter.normalizeProducts(products);
const dateFilteredProducts = await adapter.listProducts({
  limit: 10,
  dateFrom: "2026-03-29T09:00:00.000Z",
  dateTo: "2026-03-29T10:00:00.000Z",
  dateField: "updatedAt"
});
const dateExcludedProducts = await adapter.listProducts({
  limit: 10,
  dateFrom: "2026-03-30T09:00:00.000Z",
  dateField: "updatedAt"
});

assert.equal(products.length, 1);
assert.equal(dateFilteredProducts.length, 1);
assert.equal(dateExcludedProducts.length, 0);
assert.equal(products[0]?.sizes?.[0]?.price, 990);
assert.equal(normalized.length, 1);
assert.equal(normalized[0]?.price?.value, "990");
assert.equal(normalized[0]?.dimensions?.widthMm, 48);
assert.equal(normalized[0]?.dimensions?.heightMm, 85);
assert.equal(normalized[0]?.dimensions?.lengthMm, 48);
assert.equal(normalized[0]?.dimensions?.weightGrams, 140);
assert.equal(normalized[0]?.sku, "1234567890");

globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input);

  if (url.includes("/content/v2/get/cards/list")) {
    return new Response(
      JSON.stringify({
        cards: [
          {
            nmID: 921960801,
            vendorCode: "LOTOS_GREEN",
            title: "Лотос",
            sizes: [{}]
          }
        ],
        cursor: {
          total: 1
        }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  if (url.includes("/api/v2/list/goods/filter")) {
    return new Response("{}", { status: 401, headers: { "content-type": "application/json" } });
  }

  if (url.includes("https://card.wb.ru/cards/v4/detail")) {
    return new Response(
      JSON.stringify({
        products: [
          {
            id: 921960801,
            salePriceU: 384700
          }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  throw new Error(`Unexpected fetch URL in fallback test: ${url}`);
}) as typeof globalThis.fetch;

const fallbackProducts = await adapter.listProducts({ limit: 1 });
const fallbackNormalized = adapter.normalizeProducts(fallbackProducts);

assert.equal(fallbackProducts[0]?.sizes?.[0]?.price, 3847);
assert.equal(fallbackNormalized[0]?.price?.value, "3847");

globalThis.fetch = originalFetch;

let retryAttemptCount = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input);

  if (url.includes("/content/v2/get/cards/list")) {
    retryAttemptCount += 1;
    if (retryAttemptCount === 1) {
      return new Response(
        JSON.stringify({
          code: 8,
          message: "You have reached request rate limit per second"
        }),
        {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" }
        }
      );
    }

    return new Response(
      JSON.stringify({
        cards: [
          {
            nmID: 111,
            vendorCode: "RETRY_OK",
            title: "Retry product",
            sizes: [{}]
          }
        ],
        cursor: {
          total: 1
        }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  if (url.includes("/api/v2/list/goods/filter")) {
    return new Response(JSON.stringify({ data: { listGoods: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }

  if (url.includes("https://card.wb.ru/cards/v4/detail")) {
    return new Response(JSON.stringify({ products: [] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }

  throw new Error(`Unexpected fetch URL in retry test: ${url}`);
}) as typeof globalThis.fetch;

const retryAdapter = new WildberriesAdapter({
  apiBaseUrl: "https://content-api.wildberries.ru",
  pricesApiBaseUrl: "https://discounts-prices-api.wildberries.ru",
  apiToken: "test-token",
  contentRequestIntervalMs: 0,
  contentRetryDelayMs: 1,
  contentMaxRetries: 2
});
const retryProducts = await retryAdapter.listProducts({ limit: 1 });

assert.equal(retryAttemptCount, 2);
assert.equal(retryProducts.length, 1);
assert.equal(retryProducts[0]?.vendorCode, "RETRY_OK");

globalThis.fetch = originalFetch;

console.log("wb client smoke test passed");
