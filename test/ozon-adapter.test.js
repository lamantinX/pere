import test from "node:test";
import assert from "node:assert/strict";
import { OzonAdapter } from "../src/modules/marketplaces/ozon/ozon-client.js";
test("ozon adapter blocks product without mapping", () => {
    const adapter = new OzonAdapter({
        apiBaseUrl: "https://api-seller.ozon.ru"
    });
    const product = {
        sourceMarketplace: "wildberries",
        externalId: "1",
        title: "Test",
        category: {
            source: "wildberries",
            id: "999"
        },
        images: [],
        attributes: [],
        raw: {}
    };
    const result = adapter.buildPayload([product]);
    assert.equal(result.accepted.length, 0);
    assert.equal(result.blocked.length, 1);
});
