import type { NormalizedProduct } from "../../domain/product.js";
import { OzonAdapter } from "../marketplaces/ozon/ozon-client.js";
import type { CategoryCandidate, CategoryDecision, ConfirmedCategoryMapping } from "./types.js";
import { MappingStore } from "./mapping-store.js";

type MatcherIntent = "figurine-decor" | "antistress-toy";

interface ForcedCategoryRule {
  wbCategoryIds?: string[];
  textIncludes?: string[];
  targetName: string;
  confidence: number;
}

function normalizeText(value?: string): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(value?: string): string[] {
  return normalizeText(value)
    .split(" ")
    .map(stemToken)
    .map((item) => item.trim())
    .filter((item) => item.length > 1);
}

function stemToken(token: string): string {
  return token
    .replace(/(ками|ями|ами|ями|ов|ев|ей|ия|ий|ый|ой|ая|яя|ки|ка|ки|ки|ки|ы|и|а|я)$/u, "")
    .trim();
}

function detectIntents(product: NormalizedProduct): MatcherIntent[] {
  const haystack = normalizeText(
    [product.category?.name, product.title, product.description].filter(Boolean).join(" ")
  );
  const intents: MatcherIntent[] = [];

  if (
    haystack.includes("фигур") ||
    haystack.includes("статуэт") ||
    haystack.includes("сувенир") ||
    haystack.includes("лотос")
  ) {
    intents.push("figurine-decor");
  }

  if (
    haystack.includes("антистресс") ||
    haystack.includes("резинов") ||
    haystack.includes("гибк") ||
    haystack.includes("прикол") ||
    haystack.includes("лягушк") ||
    haystack.includes("тарантул") ||
    haystack.includes("таракан")
  ) {
    intents.push("antistress-toy");
  }

  return intents;
}

function getProductHaystack(product: NormalizedProduct): string {
  return normalizeText(
    [
      product.category?.name,
      product.title,
      product.description,
      ...product.attributes.flatMap((attribute) => [attribute.key, String(attribute.value)])
    ]
      .filter(Boolean)
      .join(" ")
  );
}

function findForcedCategoryCandidates(
  product: NormalizedProduct,
  categoryTree: Array<{ id: number; name: string; path: string[]; descriptionCategoryId?: number }>
): CategoryCandidate[] {
  const haystack = getProductHaystack(product);
  const rules: ForcedCategoryRule[] = [
    {
      wbCategoryIds: ["4121"],
      textIncludes: ["перчат", "фонар", "led"],
      targetName: "Налобный фонарь",
      confidence: 0.95
    },
    {
      wbCategoryIds: ["1673"],
      textIncludes: ["ночник", "утка", "usb"],
      targetName: "Настольный светильник",
      confidence: 0.95
    },
    {
      wbCategoryIds: ["2447"],
      textIncludes: ["стриппер", "зачистк", "провод"],
      targetName: "Стрипперы",
      confidence: 0.99
    },
    {
      wbCategoryIds: ["297"],
      textIncludes: ["брелок"],
      targetName: "Брелок",
      confidence: 0.99
    },
    {
      wbCategoryIds: ["1938"],
      textIncludes: ["пластыр"],
      targetName: "Пластырь",
      confidence: 0.98
    },
    {
      wbCategoryIds: ["2547"],
      textIncludes: ["антистресс", "поп туб", "тянущ", "тянуч"],
      targetName: "Игрушка-антистресс",
      confidence: 0.98
    },
    {
      wbCategoryIds: ["3677"],
      textIncludes: ["ресниц", "наращив"],
      targetName: "Ресницы для наращивания",
      confidence: 0.99
    },
    {
      wbCategoryIds: ["2095"],
      textIncludes: ["рогатка"],
      targetName: "Игрушечное оружие",
      confidence: 0.97
    },
    {
      wbCategoryIds: ["4121"],
      textIncludes: ["РїРµСЂС‡Р°С‚", "С„РѕРЅР°СЂ"],
      targetName: "РџРµСЂС‡Р°С‚РєРё",
      confidence: 0.93
    },
    {
      wbCategoryIds: ["721"],
      textIncludes: ["втирка", "пигмент", "призма"],
      targetName: "Пигмент",
      confidence: 0.97
    }
  ];

  const matchedRules = rules.filter((rule) => {
    const categoryMatched =
      !rule.wbCategoryIds || rule.wbCategoryIds.includes(product.category?.id ?? "");
    const textMatched =
      !rule.textIncludes || rule.textIncludes.some((token) => haystack.includes(token));

    return categoryMatched && textMatched;
  });

  return matchedRules
    .map<CategoryCandidate | undefined>((rule) => {
      const target = categoryTree.find(
        (item) => normalizeText(item.name) === normalizeText(rule.targetName)
      );

      if (!target) {
        return undefined;
      }

      return {
        id: target.id,
        name: target.name,
        path: target.path,
        descriptionCategoryId: target.descriptionCategoryId,
        confidence: rule.confidence
      };
    })
    .filter((item): item is CategoryCandidate => Boolean(item));
}

function calculateIntentBoost(
  intents: MatcherIntent[],
  candidate: { name: string; path: string[] }
): number {
  const candidateText = normalizeText([candidate.name, ...candidate.path].join(" "));
  let boost = 0;

  for (const intent of intents) {
    if (intent === "figurine-decor") {
      if (candidateText.includes("статуэт")) {
        boost += 0.45;
      }

      if (candidateText.includes("фигурк декоратив")) {
        boost += 0.45;
      }

      if (candidateText.includes("декор и интерьер")) {
        boost += 0.25;
      }

      if (candidateText.includes("сувениры и подарки")) {
        boost += 0.18;
      }

      if (candidateText.includes("дом и сад")) {
        boost += 0.12;
      }

      if (candidateText.includes("фигурки персонажей")) {
        boost -= 0.35;
      }

      if (candidateText.includes("по видеоиграм") || candidateText.includes("фильм")) {
        boost -= 0.35;
      }

      if (candidateText.includes("благотворительность")) {
        boost -= 0.4;
      }
    }

    if (intent === "antistress-toy") {
      if (candidateText.includes("игрушка антистресс")) {
        boost += 0.18;
      }

      if (candidateText.includes("детские товары") && candidateText.includes("игрушки")) {
        boost += 0.08;
      }

      if (candidateText.includes("статуэт")) {
        boost -= 0.2;
      }

      if (candidateText.includes("декор и интерьер")) {
        boost -= 0.12;
      }
    }
  }

  return boost;
}

function calculateConfidence(sourceName?: string, targetName?: string, title?: string): number {
  const source = normalizeText(sourceName);
  const target = normalizeText(targetName);

  if (!source || !target) {
    return 0;
  }

  if (source === target) {
    return 0.97;
  }

  if (source.includes(target) || target.includes(source)) {
    return 0.91;
  }

  const sourceTokens = new Set(tokenize(sourceName));
  const targetTokens = new Set(tokenize(targetName));
  const titleTokens = new Set(tokenize(title));

  let overlap = 0;
  for (const token of sourceTokens) {
    if (targetTokens.has(token)) {
      overlap += 1;
    }
  }

  let titleSupport = 0;
  for (const token of targetTokens) {
    if (titleTokens.has(token)) {
      titleSupport += 1;
    }
  }

  const sourceCoverage = sourceTokens.size === 0 ? 0 : overlap / sourceTokens.size;
  const targetCoverage = targetTokens.size === 0 ? 0 : overlap / targetTokens.size;
  const titleCoverage = targetTokens.size === 0 ? 0 : titleSupport / targetTokens.size;

  return Number(Math.min(0.89, sourceCoverage * 0.55 + targetCoverage * 0.3 + titleCoverage * 0.15).toFixed(2));
}

export class WbToOzonAutoMapper {
  constructor(
    private readonly ozonAdapter: OzonAdapter,
    private readonly mappingStore: MappingStore
  ) {}

  async getConfirmedMappingByWbCategoryId(
    wbCategoryId?: string
  ): Promise<ConfirmedCategoryMapping | undefined> {
    return this.mappingStore.getByWbCategoryId(wbCategoryId);
  }

  async resolveProducts(products: NormalizedProduct[]): Promise<CategoryDecision[]> {
    const categoryTree = await this.ozonAdapter.getCategoryTree();

    return Promise.all(
      products.map(async (product) => {
        const intents = detectIntents(product);
        const cached = await this.mappingStore.getByWbCategoryId(product.category?.id);
        if (cached) {
          return this.fromStoredMapping(product, cached);
        }

        const forcedCandidates = findForcedCategoryCandidates(product, categoryTree);
        if (forcedCandidates.length > 0) {
          const selected = forcedCandidates[0]!;
          return {
            externalId: product.externalId,
            wbCategoryId: product.category?.id,
            wbCategoryName: product.category?.name,
            status: "auto",
            confidence: selected.confidence,
            selectedCategory: {
              id: selected.id,
              name: selected.name,
              descriptionCategoryId: selected.descriptionCategoryId,
              source: "forced-rule"
            },
            candidates: forcedCandidates,
            reasons: ["Matched from forced WB to Ozon category rule"]
          } satisfies CategoryDecision;
        }

        const candidates = categoryTree
          .map((item) => ({
            ...item,
            confidence: Number(
              Math.max(
                0,
                Math.min(
                  0.99,
                  calculateConfidence(product.category?.name, item.name, product.title) +
                    calculateIntentBoost(intents, item)
                )
              ).toFixed(2)
            )
          }))
          .filter((item) => item.confidence > 0)
          .sort((left, right) => right.confidence - left.confidence)
          .slice(0, 5);

        const selected = candidates[0];
        if (!selected) {
          return {
            externalId: product.externalId,
            wbCategoryId: product.category?.id,
            wbCategoryName: product.category?.name,
            status: "blocked",
            confidence: 0,
            candidates: [],
            reasons: ["No Ozon category candidate was found"]
          } satisfies CategoryDecision;
        }

        if (selected.confidence > 0.9) {
          return {
            externalId: product.externalId,
            wbCategoryId: product.category?.id,
            wbCategoryName: product.category?.name,
            status: "auto",
            confidence: selected.confidence,
            selectedCategory: {
              id: selected.id,
              name: selected.name,
              descriptionCategoryId: selected.descriptionCategoryId,
              source: "runtime-lookup"
            },
            candidates,
            reasons: ["Matched from runtime Ozon category lookup"]
          } satisfies CategoryDecision;
        }

        if (selected.confidence >= 0.6) {
          return {
            externalId: product.externalId,
            wbCategoryId: product.category?.id,
            wbCategoryName: product.category?.name,
            status: "suggest",
            confidence: selected.confidence,
            selectedCategory: {
              id: selected.id,
              name: selected.name,
              descriptionCategoryId: selected.descriptionCategoryId,
              source: "runtime-lookup"
            },
            candidates,
            reasons: ["Confidence requires UI confirmation before push"]
          } satisfies CategoryDecision;
        }

        return {
          externalId: product.externalId,
          wbCategoryId: product.category?.id,
          wbCategoryName: product.category?.name,
          status: "blocked",
          confidence: selected.confidence,
            selectedCategory: {
              id: selected.id,
              name: selected.name,
              descriptionCategoryId: selected.descriptionCategoryId,
              source: "runtime-lookup"
            },
          candidates,
          reasons: ["Category confidence is below the safe threshold"]
        } satisfies CategoryDecision;
      })
    );
  }

  async rememberConfirmedMapping(input: {
    wbCategoryId: string;
    wbCategoryName?: string;
    ozonCategoryId: number;
    ozonCategoryName: string;
    ozonDescriptionCategoryId?: number;
    confidence?: number;
    source?: "manual-confirmed" | "push-success";
  }): Promise<void> {
    await this.mappingStore.remember({
      wbCategoryId: input.wbCategoryId,
      wbCategoryName: input.wbCategoryName,
      ozonCategoryId: input.ozonCategoryId,
      ozonCategoryName: input.ozonCategoryName,
      ozonDescriptionCategoryId: input.ozonDescriptionCategoryId,
      confidence: input.confidence ?? 1,
      source: input.source ?? "manual-confirmed",
      updatedAt: new Date().toISOString()
    });
  }

  private fromStoredMapping(
    product: NormalizedProduct,
    mapping: ConfirmedCategoryMapping
  ): CategoryDecision {
    return {
      externalId: product.externalId,
      wbCategoryId: product.category?.id,
      wbCategoryName: product.category?.name,
      status: "auto",
      confidence: 1,
      selectedCategory: {
        id: mapping.ozonCategoryId,
        name: mapping.ozonCategoryName,
        descriptionCategoryId: mapping.ozonDescriptionCategoryId,
        source: mapping.source
      },
      candidates: [
        {
          id: mapping.ozonCategoryId,
          name: mapping.ozonCategoryName,
          path: [mapping.ozonCategoryName],
          descriptionCategoryId: mapping.ozonDescriptionCategoryId,
          confidence: 1
        }
      ],
      reasons: ["Matched from stored WB to Ozon category mapping"]
    };
  }
}
