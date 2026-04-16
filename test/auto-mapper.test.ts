import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { MappingStore } from "../src/modules/mapping/mapping-store.js";
import { WbToOzonAutoMapper } from "../src/modules/mapping/auto-mapper.js";
import type { NormalizedProduct } from "../src/domain/product.js";

const mappingPath = "./data/test-category-mappings.json";
await rm(mappingPath, { force: true });

const store = new MappingStore(mappingPath);
await store.remember({
  wbCategoryId: "10",
  wbCategoryName: "Футболки",
  ozonCategoryId: 1001,
  ozonCategoryName: "Футболки",
  confidence: 1,
  source: "manual-confirmed",
  updatedAt: new Date().toISOString()
});

const autoMapper = new WbToOzonAutoMapper(
  {
    async getCategoryTree() {
      return [
        {
          id: 1001,
          name: "Футболки",
          path: ["Одежда", "Футболки"]
        }
      ];
    }
  } as never,
  store
);

const product: NormalizedProduct = {
  sourceMarketplace: "wildberries",
  externalId: "1",
  title: "Базовая футболка",
  category: {
    source: "wildberries",
    id: "10",
    name: "Футболки"
  },
  images: [],
  attributes: [],
  raw: {}
};

const [decision] = await autoMapper.resolveProducts([product]);

assert.ok(decision);
assert.equal(decision.status, "auto");
assert.equal(decision.confidence, 1);
assert.equal(decision.selectedCategory?.id, 1001);

const figurineMapper = new WbToOzonAutoMapper(
  {
    async getCategoryTree() {
      return [
        {
          id: 2001,
          name: "Фигурки по видеоиграм и фильмам",
          path: ["Хобби и творчество", "Фигурки персонажей", "Фигурки по видеоиграм и фильмам"]
        },
        {
          id: 2002,
          name: "Статуэтка",
          path: ["Дом и сад", "Декор и интерьер", "Статуэтка"]
        }
      ];
    }
  } as never,
  new MappingStore("./data/test-category-mappings-2.json")
);

const [figurineDecision] = await figurineMapper.resolveProducts([
  {
    sourceMarketplace: "wildberries",
    externalId: "2",
    title: "Лотос кристаллический зеленый премиум",
    category: {
      source: "wildberries",
      id: "236",
      name: "Фигурки и статуэтки"
    },
    images: [],
    attributes: [],
    raw: {}
  }
]);

assert.ok(figurineDecision);
assert.equal(figurineDecision.selectedCategory?.id, 2002);
assert.equal(figurineDecision.status, "auto");

const antiStressMapper = new WbToOzonAutoMapper(
  {
    async getCategoryTree() {
      return [
        {
          id: 3001,
          name: "Игрушка-антистресс",
          descriptionCategoryId: 17028973,
          path: ["Детские товары", "Игрушки", "Игрушка-антистресс"]
        },
        {
          id: 3002,
          name: "Статуэтка",
          descriptionCategoryId: 17027906,
          path: ["Дом и сад", "Декор и интерьер", "Статуэтка"]
        }
      ];
    }
  } as never,
  new MappingStore("./data/test-category-mappings-3.json")
);

const [antiStressDecision] = await antiStressMapper.resolveProducts([
  {
    sourceMarketplace: "wildberries",
    externalId: "3",
    title: "Игрушка таракан реалистичный гибкий прикол",
    category: {
      source: "wildberries",
      id: "2547",
      name: "Игрушки антистресс"
    },
    images: [],
    attributes: [],
    raw: {}
  }
]);

assert.ok(antiStressDecision);
assert.equal(antiStressDecision.selectedCategory?.id, 3001);
assert.equal(antiStressDecision.status, "auto");

const forcedRuleMapper = new WbToOzonAutoMapper(
  {
    async getCategoryTree() {
      return [
        {
          id: 4001,
          name: "Стрипперы",
          descriptionCategoryId: 17028653,
          path: ["Строительство и ремонт", "Инструменты для ремонта и строительства", "Стрипперы"]
        },
        {
          id: 4002,
          name: "Проводка для грузовика",
          descriptionCategoryId: 200001532,
          path: ["Автотовары", "Запчасти для грузовых автомобилей и спецтехники", "Проводка для грузовика"]
        }
      ];
    }
  } as never,
  new MappingStore("./data/test-category-mappings-4.json")
);

const [forcedRuleDecision] = await forcedRuleMapper.resolveProducts([
  {
    sourceMarketplace: "wildberries",
    externalId: "4",
    title: "Мини стриппер для зачистки проводов",
    category: {
      source: "wildberries",
      id: "2447",
      name: "Инструменты для зачистки проводов"
    },
    images: [],
    attributes: [{ key: "Тип инструмента для проводов", value: "стриппер" }],
    raw: {}
  }
]);

assert.ok(forcedRuleDecision);
assert.equal(forcedRuleDecision.selectedCategory?.id, 4001);
assert.equal(forcedRuleDecision.status, "auto");
assert.equal(forcedRuleDecision.reasons[0], "Matched from forced WB to Ozon category rule");

await rm(mappingPath, { force: true });
await rm("./data/test-category-mappings-2.json", { force: true });
await rm("./data/test-category-mappings-3.json", { force: true });
await rm("./data/test-category-mappings-4.json", { force: true });

console.log("auto mapper smoke test passed");
