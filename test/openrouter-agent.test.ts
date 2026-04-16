import assert from "node:assert/strict";
import { OpenRouterMarketplaceAgent } from "../src/modules/agent/openrouter-agent.js";

const originalFetch = globalThis.fetch;

class FakeJobService {
  async createWbToOzonJob() {
    return {
      id: "job-1",
      status: "completed",
      result: {
        syncResult: {
          fetchedCount: 3,
          autoReadyCount: 3
        },
        reviewItems: [],
        reviewMessage: undefined
      }
    };
  }

  getJob() {
    return {
      id: "job-1",
      status: "completed"
    };
  }
}

class AutoContinueJobService {
  private created = 0;
  private readonly seedJobId = "11111111-1111-1111-1111-111111111111";

  async createWbToOzonJob() {
    this.created += 1;
    return {
      id: `retry-${this.created}`,
      status: "queued",
      failedExternalIds: [],
      reviewItems: []
    };
  }

  async getJob(id: string) {
    if (id === this.seedJobId) {
      return {
        id,
        status: "needs_review",
        failedExternalIds: ["wb-2"],
        reviewItems: [
          {
            externalId: "wb-1",
            wbCategoryId: "123",
            wbCategoryName: "WB Cat",
            recommendedCategory: {
              id: 321,
              name: "Ozon Cat",
              confidence: 0.9,
              descriptionCategoryId: 654
            }
          }
        ]
      };
    }

    if (id === "retry-1") {
      return {
        id,
        status: "completed",
        failedExternalIds: [],
        reviewItems: [],
        progress: {
          processedCount: 2,
          totalCount: 2,
          pushedCount: 2
        }
      };
    }

    return {
      id,
      status: "completed",
      failedExternalIds: [],
      reviewItems: []
    };
  }
}

class UnresolvedReviewJobService {
  private readonly seedJobId = "22222222-2222-2222-2222-222222222222";

  async createWbToOzonJob() {
    return {
      id: "retry-unresolved",
      status: "queued",
      failedExternalIds: [],
      reviewItems: []
    };
  }

  async getJob(id: string) {
    if (id === this.seedJobId) {
      return {
        id,
        status: "needs_review",
        failedExternalIds: [],
        reviewItems: [
          {
            externalId: "wb-3",
            title: "Сложная карточка",
            wbCategoryId: "777",
            wbCategoryName: "WB Hard",
            recommendedCategory: {
              id: 111,
              name: "Ozon Main",
              confidence: 0.55,
              descriptionCategoryId: 222
            },
            alternatives: [
              {
                id: 112,
                name: "Ozon Alt",
                confidence: 0.51,
                descriptionCategoryId: 223
              }
            ]
          }
        ]
      };
    }

    if (id === "retry-unresolved") {
      return {
        id,
        status: "needs_review",
        failedExternalIds: [],
        reviewItems: [
          {
            externalId: "wb-3",
            title: "Сложная карточка",
            wbCategoryId: "777",
            wbCategoryName: "WB Hard",
            recommendedCategory: {
              id: 111,
              name: "Ozon Main",
              confidence: 0.55,
              descriptionCategoryId: 222
            },
            alternatives: [
              {
                id: 112,
                name: "Ozon Alt",
                confidence: 0.51,
                descriptionCategoryId: 223
              }
            ]
          }
        ]
      };
    }

    return undefined;
  }
}

class FakeAutoMapper {
  async rememberConfirmedMapping() {}
}

class FakeAttributeOverrideStore {
  async upsert() {}
}

class FakeExecutor {
  async loadProducts() {
    return [];
  }
}

let requestCount = 0;
globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
  requestCount += 1;
  const body = JSON.parse(String(init?.body ?? "{}"));

  if (requestCount === 1) {
    assert.equal(body.model, "openrouter/auto");
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "call-1",
                  type: "function",
                  function: {
                    name: "create_wb_to_ozon_job",
                    arguments: JSON.stringify({
                      limit: 3,
                      pushToTarget: false,
                      includeRaw: false
                    })
                  }
                }
              ]
            }
          }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  const toolMessage = body.messages.find((message: { role: string }) => message.role === "tool");
  if (!toolMessage) {
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "No tool call emitted."
            }
          }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: "Transfer job created. 3 cards are ready and no review is needed."
          }
        }
      ]
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}) as typeof globalThis.fetch;

const agent = new OpenRouterMarketplaceAgent(
  {
    apiBaseUrl: "https://openrouter.ai/api/v1",
    apiKey: "test-key",
    model: "openrouter/auto",
    appName: "pere-marketplace-bridge"
  },
  new FakeJobService() as never,
  new FakeAutoMapper() as never,
  new FakeAttributeOverrideStore() as never,
  new FakeExecutor() as never
);

const result = await agent.run({
  message: "Перенеси 3 карточки из WB в Ozon в dry-run режиме"
});

assert.equal(requestCount, 1);
assert.match(result.message, /Transfer job completed/);
assert.equal(result.toolTrace.length, 1);
assert.equal(result.toolTrace[0]?.tool, "create_wb_to_ozon_job");

console.log("openrouter agent smoke test passed");

const autoContinueAgent = new OpenRouterMarketplaceAgent(
  {
    apiBaseUrl: "https://openrouter.ai/api/v1",
    apiKey: "test-key",
    model: "openrouter/auto",
    appName: "pere-marketplace-bridge"
  },
  new AutoContinueJobService() as never,
  new FakeAutoMapper() as never,
  new FakeAttributeOverrideStore() as never,
  new FakeExecutor() as never
);

const autoContinueResult = await autoContinueAgent.run({
  message: "Продолжи job 11111111-1111-1111-1111-111111111111"
});

assert.match(autoContinueResult.message, /Transfer job completed/);
assert.equal(
  autoContinueResult.toolTrace.filter((item) => item.tool === "create_wb_to_ozon_job").length,
  1
);
assert.equal(
  autoContinueResult.toolTrace.filter((item) => item.tool === "confirm_wb_to_ozon_category")
    .length,
  1
);

console.log("openrouter agent auto-continue smoke test passed");

const unresolvedReviewAgent = new OpenRouterMarketplaceAgent(
  {
    apiBaseUrl: "https://openrouter.ai/api/v1",
    apiKey: "test-key",
    model: "openrouter/auto",
    appName: "pere-marketplace-bridge"
  },
  new UnresolvedReviewJobService() as never,
  new FakeAutoMapper() as never,
  new FakeAttributeOverrideStore() as never,
  new FakeExecutor() as never
);

const unresolvedReviewResult = await unresolvedReviewAgent.run({
  message: "Продолжи job 22222222-2222-2222-2222-222222222222"
});

assert.match(unresolvedReviewResult.message, /Какую категорию Ozon выбрать/);
assert.match(unresolvedReviewResult.message, /Сложная карточка/);
assert.match(unresolvedReviewResult.message, /Ozon Main/);

console.log("openrouter agent clarification smoke test passed");

globalThis.fetch = originalFetch;
