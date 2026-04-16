import type { NormalizedProduct } from "../../../domain/product.js";
import type { OzonProductPayload } from "./types.js";

export interface OzonCategoryMapping {
  ozonCategoryId: number;
  buildAttributes(product: NormalizedProduct): OzonProductPayload["attributes"];
}

const mappings: Record<string, OzonCategoryMapping> = {};

export function resolveOzonCategoryMapping(
  product: NormalizedProduct
): OzonCategoryMapping | undefined {
  const categoryId = product.category?.id;
  if (!categoryId) {
    return undefined;
  }

  return mappings[categoryId];
}

