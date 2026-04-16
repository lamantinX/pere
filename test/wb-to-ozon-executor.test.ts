import assert from "node:assert/strict";
import type { NormalizedProduct } from "../src/domain/product.js";
import type { CategoryDecision } from "../src/modules/mapping/types.js";
import { WbToOzonExecutor } from "../src/modules/sync/wb-to-ozon-executor.js";

const baseProduct: NormalizedProduct = {
  sourceMarketplace: "wildberries",
  externalId: "wb-1",
  vendorCode: "SKU-1",
  title: "Тестовая фигурка",
  description: "Описание фигурки",
  brand: "BrandX",
  images: [{ url: "https://example.com/1.jpg", order: 0 }],
  dimensions: { widthMm: 100, heightMm: 80, lengthMm: 70, weightGrams: 120 },
  attributes: [],
  raw: {}
};

class FakeWbAdapter {
  readonly marketplace = "wildberries";

  constructor(private readonly products: NormalizedProduct[]) {}

  async listProducts(): Promise<NormalizedProduct[]> {
    return this.products;
  }

  normalizeProducts(products: NormalizedProduct[]): NormalizedProduct[] {
    return products;
  }
}

class FakeOzonAdapter {
  readonly marketplace = "ozon";

  constructor(
    private readonly attributesByCategory: Record<number, Array<{ id: number; name: string; is_required?: boolean }>>
  ) {}

  async getCategoryTree() {
    return [];
  }

  async getCategoryAttributes(input: { categoryId: number }) {
    return this.attributesByCategory[input.categoryId] ?? [];
  }

  async getAttributeDictionaryValues() {
    return [];
  }

  buildPayload(
    products: Array<{
      product: NormalizedProduct;
      categoryId: number;
      categoryName: string;
      descriptionCategoryId?: number;
      attributes: Array<{ id: number; values: Array<{ value: string }> }>;
    }>
  ) {
    return {
      accepted: products.map((item) => ({
        product: item.product,
        payload: {
          offer_id: item.product.vendorCode ?? item.product.externalId,
          name: item.product.title,
          category_id: item.descriptionCategoryId ?? item.categoryId,
          type_id: item.categoryId,
          description_category_id: item.descriptionCategoryId,
          attributes: item.attributes
        }
      })),
      blocked: [],
      warnings: []
    };
  }

  async pushPayload() {
    return { pushedCount: 0 };
  }

  async getImportInfo() {
    return undefined;
  }
}

class FakeAutoMapper {
  constructor(private readonly decisions: CategoryDecision[]) {}

  async resolveProducts() {
    return this.decisions;
  }

  async rememberConfirmedMapping() {}
}

class FakeAttributeOverrideStore {
  async listForExternalId() {
    return [];
  }
}

const autoResolvedExecutor = new WbToOzonExecutor(
  new FakeWbAdapter([baseProduct]) as never,
  new FakeOzonAdapter({
    100: [{ id: 1, name: "Неизвестный обязательный атрибут", is_required: true }],
    200: [{ id: 2, name: "Аннотация", is_required: true }]
  }) as never,
  new FakeAutoMapper([
    {
      externalId: "wb-1",
      wbCategoryId: "1",
      wbCategoryName: "Фигурки",
      status: "suggest",
      confidence: 0.7,
      selectedCategory: {
        id: 100,
        name: "Плохая категория",
        descriptionCategoryId: 1000,
        source: "runtime-lookup"
      },
      candidates: [
        {
          id: 100,
          name: "Плохая категория",
          path: ["Плохая категория"],
          descriptionCategoryId: 1000,
          confidence: 0.7
        },
        {
          id: 200,
          name: "Статуэтка",
          path: ["Статуэтка"],
          descriptionCategoryId: 2000,
          confidence: 0.82
        }
      ],
      reasons: ["Confidence requires UI confirmation before push"]
    }
  ]) as never,
  new FakeAttributeOverrideStore() as never
);

const autoResolved = await autoResolvedExecutor.execute({ pushToTarget: false });
assert.equal(autoResolved.syncResult.autoReadyCount, 1);
assert.equal(autoResolved.reviewItems.length, 0);
assert.equal(autoResolved.syncResult.targetPayload[0]?.type_id, 200);

const reviewExecutor = new WbToOzonExecutor(
  new FakeWbAdapter([{ ...baseProduct, externalId: "wb-2", title: "Неоднозначный товар" }]) as never,
  new FakeOzonAdapter({
    300: [{ id: 1, name: "Неизвестный обязательный атрибут", is_required: true }],
    400: [{ id: 2, name: "Другой обязательный атрибут", is_required: true }]
  }) as never,
  new FakeAutoMapper([
    {
      externalId: "wb-2",
      wbCategoryId: "2",
      wbCategoryName: "Неясная категория",
      status: "blocked",
      confidence: 0.4,
      selectedCategory: {
        id: 300,
        name: "Категория 1",
        descriptionCategoryId: 3000,
        source: "runtime-lookup"
      },
      candidates: [
        {
          id: 300,
          name: "Категория 1",
          path: ["Категория 1"],
          descriptionCategoryId: 3000,
          confidence: 0.4
        },
        {
          id: 400,
          name: "Категория 2",
          path: ["Категория 2"],
          descriptionCategoryId: 4000,
          confidence: 0.39
        }
      ],
      reasons: ["Category confidence is below the safe threshold"]
    }
  ]) as never,
  new FakeAttributeOverrideStore() as never
);

const reviewResult = await reviewExecutor.execute({ pushToTarget: false });
assert.equal(reviewResult.syncResult.autoReadyCount, 0);
assert.equal(reviewResult.reviewItems.length, 1);
assert.match(reviewResult.reviewMessage ?? "", /Ozon category review is required/);
assert.match(reviewResult.reviewMessage ?? "", /Неоднозначный товар/);
assert.match(reviewResult.reviewMessage ?? "", /Recommended category/);

console.log("wb to ozon executor smoke test passed");
