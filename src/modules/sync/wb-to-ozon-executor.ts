import type { NormalizedProduct } from "../../domain/product.js";
import type { SourceListOptions, SyncOptions, SyncResult } from "../marketplaces/contracts.js";
import { buildObviousOzonAttributes } from "../marketplaces/ozon/attribute-builder.js";
import { OzonAdapter } from "../marketplaces/ozon/ozon-client.js";
import type { OzonCategoryAttribute, OzonProductPayload } from "../marketplaces/ozon/types.js";
import { WildberriesAdapter } from "../marketplaces/wildberries/wb-client.js";
import type { WildberriesCardsCursor } from "../marketplaces/wildberries/types.js";
import { AttributeOverrideStore } from "../mapping/attribute-override-store.js";
import { WbToOzonAutoMapper } from "../mapping/auto-mapper.js";
import type { CategoryCandidate, CategoryDecision } from "../mapping/types.js";

export interface WbToOzonReviewItem {
  externalId: string;
  title: string;
  wbCategoryId?: string;
  wbCategoryName?: string;
  recommendedCategory?: {
    id: number;
    name: string;
    confidence: number;
    descriptionCategoryId?: number;
  };
  alternatives: Array<{
    id: number;
    name: string;
    confidence: number;
    descriptionCategoryId?: number;
    missingRequired: string[];
  }>;
  reasons: string[];
}

export interface WbToOzonExecutionResult {
  syncResult: SyncResult<OzonProductPayload>;
  reviewItems: WbToOzonReviewItem[];
  reviewMessage?: string;
  acceptedExternalIds: string[];
}

type CandidateAttempt = {
  candidate: CategoryCandidate;
  attributes: OzonProductPayload["attributes"];
  missingRequired: string[];
};

type PayloadInput = {
  product: NormalizedProduct;
  categoryId: number;
  categoryName: string;
  descriptionCategoryId?: number;
  attributes: OzonProductPayload["attributes"];
};

export class WbToOzonExecutor {
  constructor(
    private readonly sourceAdapter: WildberriesAdapter,
    private readonly targetAdapter: OzonAdapter,
    private readonly autoMapper: WbToOzonAutoMapper,
    private readonly attributeOverrideStore: AttributeOverrideStore,
    private readonly options?: {
      universalBrandFallback?: string;
    }
  ) {}

  async execute(options: SyncOptions = {}): Promise<WbToOzonExecutionResult> {
    const normalizedProducts = await this.loadProducts(options);
    return this.executeProducts(normalizedProducts, options);
  }

  async loadProducts(options: SourceListOptions & { includeRaw?: boolean } = {}): Promise<NormalizedProduct[]> {
    const rawProducts = await this.sourceAdapter.listProducts({
      limit: options.limit,
      all: options.all,
      externalIds: options.externalIds,
      wbCategoryId: options.wbCategoryId,
      wbCategoryName: options.wbCategoryName,
      dateFrom: options.dateFrom,
      dateTo: options.dateTo,
      dateField: options.dateField
    });

    return this.sourceAdapter.normalizeProducts(rawProducts).map((product) =>
      options.includeRaw ? product : { ...product, raw: undefined }
    );
  }

  async loadProductPage(
    options: SourceListOptions & {
      includeRaw?: boolean;
      cursor?: WildberriesCardsCursor;
    } = {}
  ): Promise<{
    products: NormalizedProduct[];
    nextCursor?: WildberriesCardsCursor;
    total: number;
  }> {
    const page = await this.sourceAdapter.listProductsPage({
      limit: options.limit,
      externalIds: options.externalIds,
      wbCategoryId: options.wbCategoryId,
      wbCategoryName: options.wbCategoryName,
      dateFrom: options.dateFrom,
      dateTo: options.dateTo,
      dateField: options.dateField,
      cursor: options.cursor
    });

    return {
      products: this.sourceAdapter.normalizeProducts(page.cards).map((product) =>
        options.includeRaw ? product : { ...product, raw: undefined }
      ),
      nextCursor: page.nextCursor,
      total: page.total
    };
  }

  async filterExistingInTarget(products: NormalizedProduct[]): Promise<{
    newProducts: NormalizedProduct[];
    existingExternalIds: string[];
  }> {
    const offerToExternalId = new Map<string, string>();
    const offerIds: string[] = [];

    for (const product of products) {
      const offerId = product.vendorCode ?? product.externalId;
      offerIds.push(offerId);
      offerToExternalId.set(offerId, product.externalId);
    }

    const existingOfferIds = await this.targetAdapter.getExistingOfferIds(offerIds);
    const existingExternalIds = [...existingOfferIds]
      .map((offerId) => offerToExternalId.get(offerId))
      .filter((externalId): externalId is string => typeof externalId === "string");

    return {
      newProducts: products.filter((product) => !existingOfferIds.has(product.vendorCode ?? product.externalId)),
      existingExternalIds
    };
  }

  async executeProducts(
    normalizedProducts: NormalizedProduct[],
    options: SyncOptions = {}
  ): Promise<WbToOzonExecutionResult> {
    const decisions = await this.autoMapper.resolveProducts(normalizedProducts);
    const payloadInputs: PayloadInput[] = [];
    const warnings: string[] = [];
    const suggestedItems: SyncResult<OzonProductPayload>["suggestedItems"] = [];
    const blockedItems: SyncResult<OzonProductPayload>["blockedItems"] = [];
    const reviewItems: WbToOzonReviewItem[] = [];

    for (const product of normalizedProducts) {
      const decision = decisions.find((item) => item.externalId === product.externalId);
      if (!decision) {
        blockedItems.push({
          externalId: product.externalId,
          confidence: 0,
          reasons: ["Mapping decision was not generated"]
        });
        continue;
      }

      const attempts = await this.tryCandidateAttempts(product, decision, {
        lightweightMode: options.lightweightMode,
        maxCandidateAttempts: options.maxCandidateAttempts
      });
      const acceptedAttempt = this.pickAcceptedAttempt(decision, attempts);

      if (acceptedAttempt) {
        if (acceptedAttempt.candidate.id !== decision.selectedCategory?.id) {
          warnings.push(
            `Product ${product.externalId} auto-switched to Ozon category ${acceptedAttempt.candidate.name}`
          );
        }

        warnings.push(...decision.reasons);
        payloadInputs.push({
          product,
          categoryId: acceptedAttempt.candidate.id,
          categoryName: acceptedAttempt.candidate.name,
          descriptionCategoryId: acceptedAttempt.candidate.descriptionCategoryId,
          attributes: acceptedAttempt.attributes
        });
        continue;
      }

      const reviewItem = this.toReviewItem(product, decision, attempts);
      if (reviewItem) {
        reviewItems.push(reviewItem);
      }

      if (decision.status === "suggest") {
        suggestedItems.push({
          externalId: product.externalId,
          confidence: decision.confidence,
          selectedCategory: decision.selectedCategory,
          candidates: decision.candidates.map((item) => ({
            id: item.id,
            name: item.name,
            confidence: item.confidence
          })),
          reasons: reviewItem?.reasons ?? decision.reasons
        });
        continue;
      }

      blockedItems.push({
        externalId: product.externalId,
        confidence: decision.confidence,
        reasons: reviewItem?.reasons ?? decision.reasons
      });
    }

    const transformed = this.targetAdapter.buildPayload(payloadInputs);
    warnings.push(...transformed.warnings);
    const payload = transformed.accepted.map((item) => item.payload);

    let pushedCount = 0;
    let importTaskId: string | undefined;
    let importItems:
      | Array<{
          offerId?: string;
          productId?: number;
          status?: string;
          errors?: Array<{
            code?: string;
            message?: string;
          }>;
        }>
      | undefined;
    if (options.pushToTarget) {
      const result = await this.targetAdapter.pushPayload(payload);
      pushedCount = result.pushedCount;
      importTaskId = result.taskId;

      if (result.taskId && options.awaitImportInfo !== false) {
        const importInfo = await this.targetAdapter.getImportInfo(result.taskId);
        importItems = (importInfo?.items ?? []).map((item) => ({
          offerId: item.offer_id,
          productId: item.product_id,
          status: item.status,
          errors: item.errors?.map((error) => ({
            code: error.code,
            message: error.message
          }))
        }));
      }

      for (const item of payloadInputs) {
        if (!item.product.category?.id) {
          continue;
        }

        await this.autoMapper.rememberConfirmedMapping({
          wbCategoryId: item.product.category.id,
          wbCategoryName: item.product.category.name,
          ozonCategoryId: item.categoryId,
          ozonCategoryName: item.categoryName,
          ozonDescriptionCategoryId: item.descriptionCategoryId,
          confidence: 1,
          source: "push-success"
        });
      }
    }

    const syncResult: SyncResult<OzonProductPayload> = {
      sourceMarketplace: this.sourceAdapter.marketplace,
      targetMarketplace: this.targetAdapter.marketplace,
      fetchedCount: normalizedProducts.length,
      normalizedCount: normalizedProducts.length,
      autoReadyCount: payload.length,
      suggestedCount: suggestedItems.length,
      blockedCount: blockedItems.length + transformed.blocked.length,
      pushedCount,
      importTaskId,
      importItems,
      failedCount: 0,
      warnings,
      normalizedProducts,
      targetPayload: payload,
      suggestedItems,
      blockedItems: [
        ...blockedItems,
        ...transformed.blocked.map((item) => ({
          externalId: item.product.externalId,
          confidence: 1,
          reasons: item.reasons
        }))
      ]
    };

    return {
      syncResult,
      reviewItems,
      reviewMessage: buildReviewMessage(reviewItems),
      acceptedExternalIds: payloadInputs.map((item) => item.product.externalId)
    };
  }

  private async tryCandidateAttempts(
    product: NormalizedProduct,
    decision: CategoryDecision,
    options?: {
      lightweightMode?: boolean;
      maxCandidateAttempts?: number;
    }
  ): Promise<CandidateAttempt[]> {
    const candidateLimit =
      typeof options?.maxCandidateAttempts === "number"
        ? Math.max(1, options.maxCandidateAttempts)
        : options?.lightweightMode
          ? 1
          : 3;
    const candidates = dedupeCandidates(decision, candidateLimit);
    const attempts: CandidateAttempt[] = [];

    for (const candidate of candidates) {
      const categoryAttributes = await this.targetAdapter.getCategoryAttributes({
        categoryId: candidate.id,
        descriptionCategoryId: candidate.descriptionCategoryId
      });
      const builtAttributes = await this.buildAttributesForCandidate(
        product,
        candidate,
        categoryAttributes
      );
      attempts.push({
        candidate,
        attributes: builtAttributes.values,
        missingRequired: builtAttributes.missingRequired
      });
    }

    return attempts.sort((left, right) => {
      if (left.missingRequired.length !== right.missingRequired.length) {
        return left.missingRequired.length - right.missingRequired.length;
      }

      return right.candidate.confidence - left.candidate.confidence;
    });
  }

  private async buildAttributesForCandidate(
    product: NormalizedProduct,
    candidate: CategoryCandidate,
    categoryAttributes: OzonCategoryAttribute[]
  ) {
    const manualOverrides = Object.fromEntries(
      (await this.attributeOverrideStore.listForExternalId(product.externalId)).map((item) => [
        item.attributeName.toLowerCase().trim(),
        item.values
      ])
    );
    const knownBrandFallbackValue =
      typeof this.targetAdapter.getKnownBrandFallbackValue === "function"
        ? await this.targetAdapter.getKnownBrandFallbackValue(
            this.options?.universalBrandFallback
          )
        : undefined;

    return buildObviousOzonAttributes(product, categoryAttributes, {
      manualOverrides,
      selectedCategoryId: candidate.id,
      selectedCategoryName: candidate.name,
      universalBrandFallback: this.options?.universalBrandFallback,
      knownBrandFallbackValue,
      resolveDictionaryValues: async (attribute) =>
        this.targetAdapter.getAttributeDictionaryValues({
          categoryId: candidate.id,
          descriptionCategoryId: candidate.descriptionCategoryId,
          attributeId: attribute.id
        })
    });
  }

  private pickAcceptedAttempt(
    decision: CategoryDecision,
    attempts: CandidateAttempt[]
  ): CandidateAttempt | undefined {
    const perfectAttempt = attempts.find((attempt) => attempt.missingRequired.length === 0);
    if (!perfectAttempt) {
      return undefined;
    }

    if (decision.status === "auto") {
      return perfectAttempt;
    }

    if (perfectAttempt.candidate.confidence >= 0.75) {
      return perfectAttempt;
    }

    return undefined;
  }

  private toReviewItem(
    product: NormalizedProduct,
    decision: CategoryDecision,
    attempts: CandidateAttempt[]
  ): WbToOzonReviewItem | undefined {
    const alternatives = attempts.slice(0, 3).map((attempt) => ({
      id: attempt.candidate.id,
      name: attempt.candidate.name,
      confidence: attempt.candidate.confidence,
      descriptionCategoryId: attempt.candidate.descriptionCategoryId,
      missingRequired: attempt.missingRequired
    }));
    const recommendedCategory = alternatives[0];

    if (!recommendedCategory) {
      return undefined;
    }

    const reasons = [...decision.reasons];
    if (recommendedCategory.missingRequired.length > 0) {
      reasons.push(
        `Best candidate still misses required fields: ${recommendedCategory.missingRequired.join(", ")}`
      );
    } else {
      reasons.push("Best candidate needs manual confirmation before push");
    }

    return {
      externalId: product.externalId,
      title: product.title,
      wbCategoryId: product.category?.id,
      wbCategoryName: product.category?.name,
      recommendedCategory,
      alternatives,
      reasons
    };
  }
}

function dedupeCandidates(
  decision: CategoryDecision,
  maxCandidates = 3
): CategoryCandidate[] {
  const items: CategoryCandidate[] = [];
  const seen = new Set<string>();

  const pushCandidate = (candidate?: {
    id: number;
    name: string;
    confidence?: number;
    descriptionCategoryId?: number;
    path?: string[];
  }) => {
    if (!candidate) {
      return;
    }

    const key = `${candidate.id}:${candidate.descriptionCategoryId ?? 0}`;
    if (seen.has(key)) {
      return;
    }

    seen.add(key);
    items.push({
      id: candidate.id,
      name: candidate.name,
      path: candidate.path ?? [candidate.name],
      descriptionCategoryId: candidate.descriptionCategoryId,
      confidence: candidate.confidence ?? 1
    });
  };

  pushCandidate(
    decision.selectedCategory
      ? {
          id: decision.selectedCategory.id,
          name: decision.selectedCategory.name,
          descriptionCategoryId: decision.selectedCategory.descriptionCategoryId,
          confidence: decision.confidence
        }
      : undefined
  );

  for (const candidate of decision.candidates) {
    pushCandidate(candidate);
  }

  return items.slice(0, maxCandidates);
}

export function buildReviewMessage(reviewItems: WbToOzonReviewItem[]): string | undefined {
  if (reviewItems.length === 0) {
    return undefined;
  }

  const lines = ["Ozon category review is required:"];

  for (const [index, item] of reviewItems.entries()) {
    const recommendation = item.recommendedCategory
      ? `${item.recommendedCategory.name} (${item.recommendedCategory.confidence.toFixed(2)})`
      : "no confident candidate";
    const backup = item.alternatives
      .slice(1)
      .map((alternative) => `${alternative.name} (${alternative.confidence.toFixed(2)})`)
      .join(", ");

    lines.push(
      `${index + 1}. ${item.title} [${item.externalId}]`,
      `WB category: ${item.wbCategoryName ?? "not specified"}`,
      `Recommended category: ${recommendation}`,
      backup ? `Alternatives: ${backup}` : "Alternatives: none",
      `Reason: ${item.reasons.join("; ")}`
    );
  }

  return lines.join("\n");
}
