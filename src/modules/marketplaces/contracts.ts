import type { NormalizedProduct } from "../../domain/product.js";

export interface DirectionDescriptor {
  source: string;
  target: string;
  status: "ready" | "planned";
}

export interface SourceListOptions {
  limit?: number;
  all?: boolean;
  externalIds?: string[];
  wbCategoryId?: string;
  wbCategoryName?: string;
  dateFrom?: string;
  dateTo?: string;
  dateField?: "createdAt" | "updatedAt";
  enrichPrices?: boolean;
}

export interface SyncOptions {
  limit?: number;
  pushToTarget?: boolean;
  includeRaw?: boolean;
  awaitImportInfo?: boolean;
  lightweightMode?: boolean;
  maxCandidateAttempts?: number;
  all?: boolean;
  externalIds?: string[];
  wbCategoryId?: string;
  wbCategoryName?: string;
  dateFrom?: string;
  dateTo?: string;
  dateField?: "createdAt" | "updatedAt";
  batchSize?: number;
  forceRetry?: boolean;
}

export interface SyncResult<TTargetPayload = unknown> {
  sourceMarketplace: string;
  targetMarketplace: string;
  fetchedCount: number;
  normalizedCount: number;
  autoReadyCount: number;
  suggestedCount: number;
  blockedCount: number;
  pushedCount: number;
  importTaskId?: string;
  importItems?: Array<{
    offerId?: string;
    productId?: number;
    status?: string;
    errors?: Array<{
      code?: string;
      message?: string;
    }>;
  }>;
  failedCount: number;
  warnings: string[];
  normalizedProducts: NormalizedProduct[];
  targetPayload: TTargetPayload[];
  suggestedItems: Array<{
    externalId: string;
    confidence: number;
    selectedCategory?: {
      id: number;
      name: string;
      descriptionCategoryId?: number;
      source: string;
    };
    candidates: Array<{
      id: number;
      name: string;
      confidence: number;
    }>;
    reasons: string[];
  }>;
  blockedItems: Array<{
    externalId: string;
    confidence: number;
    reasons: string[];
  }>;
}

export interface SourceMarketplaceAdapter<TRawProduct> {
  readonly marketplace: string;
  listProducts(options: SourceListOptions): Promise<TRawProduct[]>;
  normalizeProducts(products: TRawProduct[]): NormalizedProduct[];
}

export interface TargetPayloadBuildResult<TPayload> {
  accepted: Array<{
    product: NormalizedProduct;
    payload: TPayload;
  }>;
  blocked: Array<{
    product: NormalizedProduct;
    reasons: string[];
  }>;
  warnings: string[];
}

export interface TargetMarketplaceAdapter<TPayload, TBuildInput = NormalizedProduct> {
  readonly marketplace: string;
  buildPayload(products: TBuildInput[]): TargetPayloadBuildResult<TPayload>;
  pushPayload(payload: TPayload[]): Promise<{
    pushedCount: number;
    taskId?: string;
  }>;
}
