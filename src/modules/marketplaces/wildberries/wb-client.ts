import { HttpError, requestJson } from "../../../lib/http.js";
import type { SourceListOptions, SourceMarketplaceAdapter } from "../contracts.js";
import type { NormalizedProduct } from "../../../domain/product.js";
import {
  parseWildberriesCardsResponse,
  type WildberriesCard,
  type WildberriesCardsCursor,
  type WildberriesCardsListResponse,
  type WildberriesCardsResponse,
  type WildberriesPublicDetail,
  type WildberriesPublicDetailsResponse,
  type WildberriesPublicDetailSize,
  type WildberriesPriceItem,
  type WildberriesPricesResponse
} from "./types.js";

interface WildberriesClientOptions {
  apiBaseUrl: string;
  pricesApiBaseUrl: string;
  apiToken?: string;
  pricesApiToken?: string;
  contentRequestIntervalMs?: number;
  contentRetryDelayMs?: number;
  contentMaxRetries?: number;
}

export class WildberriesAdapter implements SourceMarketplaceAdapter<WildberriesCard> {
  readonly marketplace = "wildberries";
  private contentRequestChain: Promise<void> = Promise.resolve();
  private nextContentRequestAt = 0;

  constructor(private readonly options: WildberriesClientOptions) {}

  async listProducts(options: SourceListOptions): Promise<WildberriesCard[]> {
    if (!this.options.apiToken) {
      throw new Error("WB_API_TOKEN is required");
    }

    if (options.externalIds?.length) {
      return this.listProductsByExternalIds(options);
    }

    const externalIdsCount = options.externalIds?.length ?? 0;
    const shouldLoadAll = options.all === true && !options.externalIds?.length;
    const targetCount = shouldLoadAll
      ? Number.POSITIVE_INFINITY
      : options.limit ?? (externalIdsCount > 0 ? externalIdsCount : 100);
    const products: WildberriesCard[] = [];
    let cursor: WildberriesCardsCursor | undefined;

    while (products.length < targetCount) {
      const page = await this.listProductsPage({
        ...options,
        cursor,
        limit: Math.min(targetCount - products.length, 100)
      });
      products.push(...page.cards);

      if (!page.nextCursor || page.total < Math.min(targetCount - products.length + page.cards.length, 100)) {
        break;
      }

      cursor = page.nextCursor;
    }

    return products.slice(0, options.all ? undefined : options.limit);
  }

  async listProductsPage(
    options: SourceListOptions & { cursor?: WildberriesCardsCursor }
  ): Promise<WildberriesCardsListResponse> {
    if (!this.options.apiToken) {
      throw new Error("WB_API_TOKEN is required");
    }

    const externalIdsCount = options.externalIds?.length ?? 0;
    const pageSize = Math.min(options.limit ?? (externalIdsCount > 0 ? externalIdsCount : 100), 100);
    const response = await this.requestCardsList({
      settings: {
        cursor: {
          limit: pageSize,
          ...(options.cursor ?? {})
        },
        filter: {
          withPhoto: -1,
          ...(shouldSendDateFilter(options) ? buildDateFilter(options) : {})
        }
      }
    });

    const parsed = parseWildberriesCardsResponse(response);
    const filteredCards = parsed.cards.filter((card) => matchesSelection(card, options));
    const cards = filteredCards.slice(0, options.limit);
    const enrichedCards =
      options.enrichPrices === false ? cards : await this.enrichProducts(cards);

    return {
      cards: enrichedCards,
      nextCursor: parsed.nextCursor,
      total: parsed.total
    };
  }

  private async enrichProducts(products: WildberriesCard[]): Promise<WildberriesCard[]> {
    const nmIds = products.map((product) => product.nmID);
    const [pricesByNmId, publicDetailsByNmId] = await Promise.all([
      this.getPricesByNmId(nmIds),
      this.getPublicDetailsByNmId(nmIds)
    ]);

    return products.map((product) => {
      const priceItem = pricesByNmId.get(product.nmID);
      const publicDetail = publicDetailsByNmId.get(product.nmID);

      return applyPriceData(product, priceItem, publicDetail);
    });
  }

  normalizeProducts(products: WildberriesCard[]): NormalizedProduct[] {
    return products.map((product) => {
      const firstSize = product.sizes?.[0];
      const characteristics =
        product.characteristics?.flatMap((item) =>
          (Array.isArray(item.value) ? item.value : item.value === undefined ? [] : [item.value]).map(
            (value) => ({
            key: item.name ?? "unknown",
            value
            })
          )
        ) ?? [];
      const images =
        product.photos?.flatMap((photo, index) => {
          const url = photo.big ?? photo.tm ?? "";
          if (!url) {
            return [];
          }

          return [
            {
              url,
              order: index
            }
          ];
        }) ?? [];

      return {
        sourceMarketplace: this.marketplace,
        externalId: String(product.nmID),
        sku: firstSize?.skus?.[0],
        vendorCode: product.vendorCode,
        title: product.title ?? product.vendorCode ?? `wb-${product.nmID}`,
        description: product.description,
        brand: product.brand,
        category:
          product.subjectID === undefined
            ? undefined
            : {
                source: "wildberries",
                id: String(product.subjectID),
                name: product.subjectName
              },
        images,
        dimensions: product.dimensions
          ? {
              widthMm:
                product.dimensions.width === undefined
                  ? undefined
                  : Math.round(product.dimensions.width * 10),
              heightMm:
                product.dimensions.height === undefined
                  ? undefined
                  : Math.round(product.dimensions.height * 10),
              lengthMm:
                product.dimensions.length === undefined
                  ? undefined
                  : Math.round(product.dimensions.length * 10),
              weightGrams:
                product.dimensions.weightBrutto === undefined
                  ? undefined
                  : Math.round(product.dimensions.weightBrutto * 1000)
            }
          : undefined,
        attributes: characteristics,
        price:
          firstSize?.price === undefined
            ? undefined
            : {
                currency: "RUB",
                value: String(firstSize.price)
              },
        raw: product
      };
    });
  }

  private async listProductsByExternalIds(options: SourceListOptions): Promise<WildberriesCard[]> {
    const requestedIds = [...new Set(options.externalIds ?? [])];
    const found = new Map<string, WildberriesCard>();

    for (const externalId of requestedIds) {
      const response = await this.requestCardsList({
        settings: {
          cursor: {
            limit: 3
          },
          filter: {
            withPhoto: -1,
            textSearch: externalId
          }
        }
      }, {
        timeoutMs: 5_000,
        intervalMs: 250,
        retryDelayMs: 750,
        maxRetries: 2
      });

      const parsed = parseWildberriesCardsResponse(response);
      const match = parsed.cards.find((card) => String(card.nmID) === String(externalId));
      if (match && matchesSelection(match, options)) {
        found.set(String(match.nmID), match);
      }
    }

    const matched = requestedIds
      .map((externalId) => found.get(String(externalId)))
      .filter((item): item is WildberriesCard => Boolean(item));
    const enriched =
      options.enrichPrices === false ? matched : await this.enrichProducts(matched);

    return enriched.slice(0, options.limit);
  }

  private async getPricesByNmId(
    nmIds: number[]
  ): Promise<Map<number, WildberriesPriceItem>> {
    if (nmIds.length === 0) {
      return new Map();
    }

    let response: WildberriesPricesResponse;
    try {
      response = await requestJson<WildberriesPricesResponse>(
        `${this.options.pricesApiBaseUrl}/api/v2/list/goods/filter`,
        {
          method: "POST",
          headers: {
            Authorization: this.options.pricesApiToken ?? this.options.apiToken!
          },
          body: {
            nmList: nmIds
          }
        }
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("401") ||
        message.includes("403") ||
        message.includes("token scope not allowed")
      ) {
        return new Map();
      }

      throw error;
    }

    const listGoods = response.data?.listGoods ?? [];

    return new Map(
      listGoods
        .filter((item): item is WildberriesPriceItem => typeof item.nmID === "number")
        .map((item) => [item.nmID, item])
    );
  }

  private async getPublicDetailsByNmId(
    nmIds: number[]
  ): Promise<Map<number, WildberriesPublicDetail>> {
    const cleanIds = nmIds.filter((nmId) => typeof nmId === "number" && Number.isFinite(nmId));

    if (cleanIds.length === 0) {
      return new Map();
    }

    const query = new URLSearchParams({
      appType: "1",
      curr: "rub",
      dest: "-1257786",
      nm: cleanIds.join(";")
    });
    const response = await fetch(`https://card.wb.ru/cards/v4/detail?${query.toString()}`, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      return new Map();
    }

    const payload = (await response.json()) as WildberriesPublicDetailsResponse;
    const products = payload.products ?? [];

    return new Map(
      products
        .filter((item): item is WildberriesPublicDetail & { id: number } => {
          return typeof item.id === "number";
        })
        .map((item) => [item.id, item])
    );
  }

  private async requestCardsList(body: {
    settings: {
      cursor: {
        limit: number;
        updatedAt?: string;
        nmID?: number;
      };
      filter: Record<string, unknown>;
    };
  }, options?: {
    timeoutMs?: number;
    intervalMs?: number;
    retryDelayMs?: number;
    maxRetries?: number;
  }): Promise<WildberriesCardsResponse> {
    const task = this.contentRequestChain.then(async () => {
      const waitMs = Math.max(0, this.nextContentRequestAt - Date.now());
      if (waitMs > 0) {
        await delay(waitMs);
      }

      let attempt = 0;
      let lastError: unknown;

      while (attempt < (options?.maxRetries ?? this.options.contentMaxRetries ?? 5)) {
        attempt += 1;
        try {
          const response = await requestJson<WildberriesCardsResponse>(
            `${this.options.apiBaseUrl}/content/v2/get/cards/list`,
            {
              method: "POST",
              headers: {
                Authorization: this.options.apiToken!
              },
              body,
              timeoutMs: options?.timeoutMs
            }
          );
          this.nextContentRequestAt =
            Date.now() + (options?.intervalMs ?? this.options.contentRequestIntervalMs ?? 1_200);
          return response;
        } catch (error) {
          lastError = error;
          if (
            !shouldRetryContentRequest(error) ||
            attempt >= (options?.maxRetries ?? this.options.contentMaxRetries ?? 5)
          ) {
            throw error;
          }

          const retryDelay = getContentRetryDelay(
            error,
            options?.retryDelayMs ?? this.options.contentRetryDelayMs ?? 2_000,
            attempt
          );
          this.nextContentRequestAt = Date.now() + retryDelay;
          await delay(retryDelay);
        }
      }

      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    });

    this.contentRequestChain = task.then(
      () => undefined,
      () => undefined
    );

    return task;
  }
}

function applyPriceData(
  product: WildberriesCard,
  priceItem?: WildberriesPriceItem,
  publicDetail?: WildberriesPublicDetail
): WildberriesCard {
  const sourceSizes = product.sizes ?? [];
  const priceSizes = priceItem?.sizes ?? [];
  const publicSizes = publicDetail?.sizes ?? [];

  const mergedSizes =
    sourceSizes.length > 0
      ? sourceSizes.map((size, index) => {
          const priceSize = priceSizes[index];
          const publicSize = publicSizes[index];
          return {
            ...size,
            price: pickWbPrice(priceSize, publicSize, publicDetail) ?? size.price
          };
        })
      : [
          {
            price: pickWbPrice(priceSizes[0], publicSizes[0], publicDetail)
          }
        ];

  if (mergedSizes.every((size) => size.price === undefined) && sourceSizes.length === 0) {
    return product;
  }

  return {
    ...product,
    sizes: mergedSizes
  };
}

function pickWbPrice(size?: {
  discountedPrice?: number;
  price?: number;
}, publicSize?: WildberriesPublicDetailSize, publicDetail?: WildberriesPublicDetail): number | undefined {
  const publicPriceCandidates = [
    publicSize?.price?.basic,
    publicSize?.price?.product,
    publicDetail?.priceU,
    publicDetail?.salePriceU
  ];

  const priceCandidates = [size?.price, size?.discountedPrice];

  for (const candidate of priceCandidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return Math.round(candidate);
    }
  }

  for (const candidate of publicPriceCandidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return Math.round(candidate / 100);
    }
  }

  return undefined;
}

function matchesSelection(card: WildberriesCard, options: SourceListOptions): boolean {
  if (options.externalIds && options.externalIds.length > 0) {
    if (!options.externalIds.includes(String(card.nmID))) {
      return false;
    }
  }

  if (options.wbCategoryId && String(card.subjectID) !== String(options.wbCategoryId)) {
    return false;
  }

  if (options.wbCategoryName) {
    const source = normalizeFilterText(card.subjectName);
    const expected = normalizeFilterText(options.wbCategoryName);
    if (!source || !expected || source !== expected) {
      return false;
    }
  }

  if (!matchesDateSelection(card, options)) {
    return false;
  }

  return true;
}

function normalizeFilterText(value?: string): string {
  return (value ?? "").trim().toLowerCase();
}

function matchesDateSelection(card: WildberriesCard, options: SourceListOptions): boolean {
  if (!options.dateFrom && !options.dateTo) {
    return true;
  }

  const dateField = options.dateField ?? "updatedAt";
  const rawValue = dateField === "createdAt" ? card.createdAt : card.updatedAt;
  if (!rawValue) {
    return false;
  }

  const cardDate = Date.parse(rawValue);
  if (!Number.isFinite(cardDate)) {
    return false;
  }

  if (options.dateFrom) {
    const fromDate = Date.parse(options.dateFrom);
    if (!Number.isFinite(fromDate) || cardDate < fromDate) {
      return false;
    }
  }

  if (options.dateTo) {
    const toDate = Date.parse(options.dateTo);
    if (!Number.isFinite(toDate) || cardDate > toDate) {
      return false;
    }
  }

  return true;
}

function buildDateFilter(options: SourceListOptions): Record<string, string> {
  const dateField = options.dateField ?? "updatedAt";
  const filter: Record<string, string> = {};

  if (options.dateFrom) {
    filter[`${dateField}From`] = options.dateFrom;
  }

  if (options.dateTo) {
    filter[`${dateField}To`] = options.dateTo;
  }

  return filter;
}

function shouldSendDateFilter(options: SourceListOptions): boolean {
  return Boolean((options.dateFrom || options.dateTo) && !options.all);
}

function shouldRetryContentRequest(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.status === 429 || error.status >= 500;
  }

  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("429") ||
    message.toLowerCase().includes("timed out") ||
    message.toLowerCase().includes("fetch failed") ||
    message.toLowerCase().includes("econnreset")
  );
}

function getContentRetryDelay(error: unknown, baseDelayMs: number, attempt: number): number {
  if (error instanceof HttpError && error.retryAfterMs) {
    return error.retryAfterMs;
  }

  return baseDelayMs * attempt;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
