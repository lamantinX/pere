import { HttpError, requestJson } from "../../../lib/http.js";
import { LookupCacheStore } from "../../mapping/lookup-cache-store.js";
import type {
  TargetMarketplaceAdapter,
  TargetPayloadBuildResult
} from "../contracts.js";
import type { NormalizedProduct } from "../../../domain/product.js";
import type {
  OzonCategoryAttribute,
  OzonDictionaryValue,
  OzonCategoryNode,
  OzonImportInfoResponse,
  OzonImportResponse,
  OzonProductInfoListResponse,
  OzonProductPayload
} from "./types.js";

interface OzonClientOptions {
  apiBaseUrl: string;
  clientId?: string;
  apiKey?: string;
  lookupCachePath?: string;
  dictionaryCacheTtlMs?: number;
  requestIntervalMs?: number;
  retryDelayMs?: number;
  maxRetries?: number;
}

let ozonRequestChain: Promise<void> = Promise.resolve();
let nextOzonRequestAt = 0;

export class OzonAdapter
  implements
    TargetMarketplaceAdapter<
      OzonProductPayload,
      {
        product: NormalizedProduct;
        categoryId: number;
        categoryName: string;
        descriptionCategoryId?: number;
        attributes: OzonProductPayload["attributes"];
      }
    >
{
  readonly marketplace = "ozon";
  private categoryTreeCache?:
    | {
        expiresAt: number;
        values: Array<{
          id: number;
          name: string;
          path: string[];
          descriptionCategoryId?: number;
        }>;
      }
    | undefined;
  private readonly categoryAttributesCache = new Map<
    string,
    {
      expiresAt: number;
      values: OzonCategoryAttribute[];
    }
  >();
  private readonly dictionaryCache = new Map<
    string,
    {
      expiresAt: number;
      values: OzonDictionaryValue[];
    }
  >();
  private readonly lookupCacheStore?: LookupCacheStore;
  private knownBrandFallbackValue?: OzonDictionaryValue | null;

  constructor(private readonly options: OzonClientOptions) {
    this.lookupCacheStore = options.lookupCachePath
      ? new LookupCacheStore(options.lookupCachePath)
      : undefined;
  }

  async getCategoryTree(): Promise<
    Array<{ id: number; name: string; path: string[]; descriptionCategoryId?: number }>
  > {
    const now = Date.now();
    if (this.categoryTreeCache && this.categoryTreeCache.expiresAt > now) {
      return this.categoryTreeCache.values;
    }

    const diskCached = await this.lookupCacheStore?.get<
      Array<{ id: number; name: string; path: string[]; descriptionCategoryId?: number }>
    >(
      "ozon:v3:category-tree"
    );
    if (diskCached) {
      this.categoryTreeCache = {
        expiresAt: now + (this.options.dictionaryCacheTtlMs ?? 3_600_000),
        values: diskCached
      };
      return diskCached;
    }

    const response = await requestCategoryTreeWithFallback(
      this.options.apiBaseUrl,
      this.getAuthHeaders(),
      this.options
    );

    const values = flattenCategoryTree(response.result ?? []);
    this.categoryTreeCache = {
      expiresAt: now + (this.options.dictionaryCacheTtlMs ?? 3_600_000),
      values
    };
    await this.lookupCacheStore?.set(
      "ozon:v3:category-tree",
      values,
      this.options.dictionaryCacheTtlMs ?? 3_600_000
    );

    return values;
  }

  async getCategoryAttributes(input: {
    categoryId: number;
    descriptionCategoryId?: number;
  }): Promise<OzonCategoryAttribute[]> {
    const cacheKey = `${input.categoryId}:${input.descriptionCategoryId ?? 0}`;
    const now = Date.now();
    const cached = this.categoryAttributesCache.get(cacheKey);

    if (cached && cached.expiresAt > now) {
      return cached.values;
    }

    const diskCached = await this.lookupCacheStore?.get<OzonCategoryAttribute[]>(
      `ozon:v2:category-attributes:${cacheKey}`
    );
    if (diskCached) {
      this.categoryAttributesCache.set(cacheKey, {
        expiresAt: now + (this.options.dictionaryCacheTtlMs ?? 3_600_000),
        values: diskCached
      });
      return diskCached;
    }

    const response = await requestCategoryAttributesWithFallback(
      this.options.apiBaseUrl,
      this.getAuthHeaders(),
      input,
      this.options
    );

    const values = response.result ?? [];
    this.categoryAttributesCache.set(cacheKey, {
      expiresAt: now + (this.options.dictionaryCacheTtlMs ?? 3_600_000),
      values
    });
    await this.lookupCacheStore?.set(
      `ozon:v2:category-attributes:${cacheKey}`,
      values,
      this.options.dictionaryCacheTtlMs ?? 3_600_000
    );

    return values;
  }

  async getAttributeDictionaryValues(input: {
    categoryId: number;
    descriptionCategoryId?: number;
    attributeId: number;
    language?: "DEFAULT" | "RU" | "EN";
    limit?: number;
  }): Promise<OzonDictionaryValue[]> {
    const language = input.language ?? "DEFAULT";
    const cacheKey = `${input.categoryId}:${input.descriptionCategoryId ?? 0}:${input.attributeId}:${language}`;
    const cached = this.dictionaryCache.get(cacheKey);
    const now = Date.now();

    if (cached && cached.expiresAt > now) {
      return cached.values;
    }

    const diskCached = await this.lookupCacheStore?.get<OzonDictionaryValue[]>(
      `ozon:v2:dictionary:${cacheKey}`
    );
    if (diskCached) {
      this.dictionaryCache.set(cacheKey, {
        expiresAt: now + (this.options.dictionaryCacheTtlMs ?? 3_600_000),
        values: diskCached
      });
      return diskCached;
    }

    const response = await requestCategoryAttributeValuesWithFallback(
      this.options.apiBaseUrl,
      this.getAuthHeaders(),
      input,
      this.options
    );

    const values = (response.result ?? [])
      .filter((item): item is { id: number; value: string } => {
        return typeof item.id === "number" && typeof item.value === "string";
      })
      .map((item) => ({
        id: item.id,
        value: item.value
      }));

    this.dictionaryCache.set(cacheKey, {
      expiresAt: now + (this.options.dictionaryCacheTtlMs ?? 3_600_000),
      values
    });
    await this.lookupCacheStore?.set(
      `ozon:v2:dictionary:${cacheKey}`,
      values,
      this.options.dictionaryCacheTtlMs ?? 3_600_000
    );

    return values;
  }

  async getKnownBrandFallbackValue(
    preferredValue?: string
  ): Promise<OzonDictionaryValue | undefined> {
    if (this.knownBrandFallbackValue !== undefined) {
      return this.knownBrandFallbackValue ?? undefined;
    }

    const candidates = [preferredValue, "???????", "??? ??????", "??? ??????", "No brand", "Noname"].filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0
    );
    const cached = await this.lookupCacheStore?.findDictionaryValueByText(candidates);

    if (cached) {
      this.knownBrandFallbackValue = cached;
      return cached;
    }

    const fallbackValue = {
      id: 126745801,
      value: preferredValue && preferredValue.trim().length > 0 ? preferredValue : "???????"
    } satisfies OzonDictionaryValue;

    this.knownBrandFallbackValue = fallbackValue;
    return fallbackValue;
  }

  buildPayload(
    products: Array<{
      product: NormalizedProduct;
      categoryId: number;
      categoryName: string;
      descriptionCategoryId?: number;
      attributes: OzonProductPayload["attributes"];
    }>
  ): TargetPayloadBuildResult<OzonProductPayload> {
    const accepted: Array<{ product: NormalizedProduct; payload: OzonProductPayload }> = [];
    const blocked: Array<{ product: NormalizedProduct; reasons: string[] }> = [];
    const warnings: string[] = [];

    for (const item of products) {
      const product = item.product;
      const reasons: string[] = [];

      if (!product.title) {
        reasons.push("Missing product title");
      }

      if (!product.images[0]?.url) {
        warnings.push(`Product ${product.externalId} has no primary image`);
      }

      if (reasons.length > 0) {
        blocked.push({ product, reasons });
        continue;
      }

      accepted.push({
        product,
        payload: {
          offer_id: product.vendorCode ?? product.externalId,
          name: product.title,
          description: product.description,
          price: product.price?.value,
          barcode: product.barcode,
          primary_image: product.images[0]?.url,
          images: product.images.map((image) => image.url),
          width: product.dimensions?.widthMm,
          height: product.dimensions?.heightMm,
          depth: product.dimensions?.lengthMm,
          weight: product.dimensions?.weightGrams,
          category_id: item.descriptionCategoryId ?? item.categoryId,
          type_id: item.categoryId,
          description_category_id: item.descriptionCategoryId,
          attributes: item.attributes
        }
      });
    }

    return { accepted, blocked, warnings };
  }

  async pushPayload(
    payload: OzonProductPayload[]
  ): Promise<{ pushedCount: number; taskId?: string }> {
    if (!this.options.clientId || !this.options.apiKey) {
      throw new Error("OZON_CLIENT_ID and OZON_API_KEY are required");
    }

    if (payload.length === 0) {
      return { pushedCount: 0 };
    }

    const response = await requestOzonJson<OzonImportResponse>(
      `${this.options.apiBaseUrl}/v3/product/import`,
      {
        method: "POST",
        headers: {
          "Client-Id": this.options.clientId,
          "Api-Key": this.options.apiKey
        },
        body: {
          items: payload
        }
      },
      this.options
    );

    return {
      pushedCount: payload.length,
      taskId:
        response.result?.task_id === undefined ? undefined : String(response.result.task_id)
    };
  }

  async getImportInfo(taskId: string): Promise<OzonImportInfoResponse["result"] | undefined> {
    const response = await requestOzonJson<OzonImportInfoResponse>(
      `${this.options.apiBaseUrl}/v1/product/import/info`,
      {
        method: "POST",
        headers: this.getAuthHeaders(),
        body: {
          task_id: Number(taskId)
        }
      },
      this.options
    );

    return response.result;
  }

  async getExistingOfferIds(offerIds: string[]): Promise<Set<string>> {
    if (offerIds.length === 0) {
      return new Set();
    }

    const existing = new Set<string>();
    const chunkSize = 1000;

    for (let index = 0; index < offerIds.length; index += chunkSize) {
      const chunk = offerIds.slice(index, index + chunkSize);
      const response = await requestOzonJson<OzonProductInfoListResponse>(
        `${this.options.apiBaseUrl}/v3/product/info/list`,
        {
          method: "POST",
          headers: this.getAuthHeaders(),
          body: {
            offer_id: chunk
          }
        },
        this.options
      );

      for (const item of response.items ?? []) {
        if (typeof item.offer_id === "string" && item.offer_id.length > 0) {
          existing.add(item.offer_id);
        }
      }
    }

    return existing;
  }

  private getAuthHeaders(): Record<string, string> {
    if (!this.options.clientId || !this.options.apiKey) {
      throw new Error("OZON_CLIENT_ID and OZON_API_KEY are required");
    }

    return {
      "Client-Id": this.options.clientId,
      "Api-Key": this.options.apiKey
    };
  }
}

async function requestCategoryTreeWithFallback(
  apiBaseUrl: string,
  headers: Record<string, string>,
  options: OzonClientOptions
): Promise<{ result?: OzonCategoryNode[] }> {
  try {
    return await requestOzonJson<{ result?: OzonCategoryNode[] }>(
      `${apiBaseUrl}/v2/category/tree`,
      {
        method: "POST",
        headers,
        body: {}
      },
      options
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("404")) {
      throw error;
    }

    return requestOzonJson<{ result?: OzonCategoryNode[] }>(
      `${apiBaseUrl}/v1/description-category/tree`,
      {
        method: "POST",
        headers,
        body: {}
      },
      options
    );
  }
}

async function requestCategoryAttributesWithFallback(
  apiBaseUrl: string,
  headers: Record<string, string>,
  input: {
    categoryId: number;
    descriptionCategoryId?: number;
  },
  options: OzonClientOptions
): Promise<{ result?: OzonCategoryAttribute[] }> {
  try {
    return await requestOzonJson<{ result?: OzonCategoryAttribute[] }>(
      `${apiBaseUrl}/v3/category/attribute`,
      {
        method: "POST",
        headers,
        body: {
          attribute_type: "ALL",
          category_id: [input.categoryId],
          language: "DEFAULT"
        }
      },
      options
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("404") || !input.descriptionCategoryId) {
      throw error;
    }

    return requestOzonJson<{ result?: OzonCategoryAttribute[] }>(
      `${apiBaseUrl}/v1/description-category/attribute`,
      {
        method: "POST",
        headers,
        body: {
          description_category_id: input.descriptionCategoryId,
          type_id: input.categoryId,
          language: "DEFAULT"
        }
      },
      options
    );
  }
}

async function requestCategoryAttributeValuesWithFallback(
  apiBaseUrl: string,
  headers: Record<string, string>,
  input: {
    categoryId: number;
    descriptionCategoryId?: number;
    attributeId: number;
    language?: "DEFAULT" | "RU" | "EN";
    limit?: number;
  },
  options: OzonClientOptions
): Promise<{
  result?: Array<{
    id?: number;
    value?: string;
  }>;
}> {
  try {
    const aggregated: Array<{ id?: number; value?: string }> = [];
    let lastValueId = 0;
    let hasNext = true;

    while (hasNext) {
      const page = await requestOzonJson<{
        result?: Array<{
          id?: number;
          value?: string;
        }>;
        has_next?: boolean;
      }>(`${apiBaseUrl}/v2/category/attribute/values`, {
        method: "POST",
        headers,
        body: {
          attribute_id: input.attributeId,
          category_id: input.categoryId,
          language: input.language ?? "DEFAULT",
          limit: input.limit ?? 500,
          last_value_id: lastValueId
        }
      }, options);

      const pageItems = page.result ?? [];
      aggregated.push(...pageItems);
      hasNext = page.has_next === true && pageItems.length > 0;
      lastValueId =
        typeof pageItems[pageItems.length - 1]?.id === "number"
          ? (pageItems[pageItems.length - 1]?.id as number)
          : 0;

      if (lastValueId === 0) {
        hasNext = false;
      }
    }

    return { result: aggregated };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("404") || !input.descriptionCategoryId) {
      throw error;
    }

    const aggregated: Array<{ id?: number; value?: string }> = [];
    let lastValueId = 0;
    let hasNext = true;

    while (hasNext) {
      const page = await requestOzonJson<{
        result?: Array<{
          id?: number;
          value?: string;
        }>;
        has_next?: boolean;
      }>(`${apiBaseUrl}/v1/description-category/attribute/values`, {
        method: "POST",
        headers,
        body: {
          description_category_id: input.descriptionCategoryId,
          type_id: input.categoryId,
          attribute_id: input.attributeId,
          language: input.language ?? "DEFAULT",
          limit: input.limit ?? 500,
          last_value_id: lastValueId
        }
      }, options);

      const pageItems = page.result ?? [];
      aggregated.push(...pageItems);
      hasNext = page.has_next === true && pageItems.length > 0;
      lastValueId =
        typeof pageItems[pageItems.length - 1]?.id === "number"
          ? (pageItems[pageItems.length - 1]?.id as number)
          : 0;

      if (lastValueId === 0) {
        hasNext = false;
      }
    }

    return { result: aggregated };
  }
}

function flattenCategoryTree(
  nodes: OzonCategoryNode[],
  parents: string[] = [],
  descriptionCategoryId?: number
): Array<{ id: number; name: string; path: string[]; descriptionCategoryId?: number }> {
  const result: Array<{
    id: number;
    name: string;
    path: string[];
    descriptionCategoryId?: number;
  }> = [];

  for (const node of nodes) {
    const name =
      node.title ??
      node.category_name ??
      node.type_name ??
      node.description ??
      "unknown";
    const id = node.type_id ?? node.category_id ?? node.description_category_id ?? 0;
    const path = [...parents, name];
    const currentDescriptionCategoryId = node.description_category_id ?? descriptionCategoryId;
    if (Array.isArray(node.children) && node.children.length > 0) {
      result.push(...flattenCategoryTree(node.children, path, currentDescriptionCategoryId));
      continue;
    }

    result.push({
      id,
      name,
      path,
      descriptionCategoryId: currentDescriptionCategoryId
    });
  }

  return result;
}

async function requestOzonJson<T>(
  url: string,
  request: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
  options: OzonClientOptions
): Promise<T> {
  const maxRetries = Math.max(1, options.maxRetries ?? 4);
  let attempt = 0;
  let lastError: unknown;

  while (attempt < maxRetries) {
    attempt += 1;

    try {
      return await queueOzonRequest(() => requestJson<T>(url, request), options);
    } catch (error) {
      lastError = error;
      if (!shouldRetryOzonRequest(error) || attempt >= maxRetries) {
        throw error;
      }

      await delay(getOzonRetryDelay(error, options));
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function queueOzonRequest<T>(operation: () => Promise<T>, options: OzonClientOptions): Promise<T> {
  const intervalMs = Math.max(0, options.requestIntervalMs ?? 700);
  const run = ozonRequestChain.then(async () => {
    const waitMs = Math.max(0, nextOzonRequestAt - Date.now());
    if (waitMs > 0) {
      await delay(waitMs);
    }

    try {
      return await operation();
    } finally {
      nextOzonRequestAt = Date.now() + intervalMs;
    }
  });

  ozonRequestChain = run.then(
    () => undefined,
    () => undefined
  );

  return run;
}

function shouldRetryOzonRequest(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.status === 429 || error.status >= 500;
  }

  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("429") ||
    message.includes("Too Many Requests") ||
    message.includes("UND_ERR_CONNECT_TIMEOUT") ||
    message.toLowerCase().includes("timed out") ||
    message.toLowerCase().includes("fetch failed")
  );
}

function getOzonRetryDelay(error: unknown, options: OzonClientOptions): number {
  if (error instanceof HttpError && error.retryAfterMs) {
    return Math.max(error.retryAfterMs, options.retryDelayMs ?? 2_000);
  }

  return Math.max(500, options.retryDelayMs ?? 2_000);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
