export interface Money {
  currency: string;
  value: string;
}

export interface ProductImage {
  url: string;
  order: number;
}

export interface ProductAttribute {
  key: string;
  value: string | number | boolean;
}

export interface ProductDimension {
  widthMm?: number;
  heightMm?: number;
  lengthMm?: number;
  weightGrams?: number;
}

export interface CategoryReference {
  source: string;
  id: string;
  name?: string;
}

export interface NormalizedProduct {
  sourceMarketplace: string;
  externalId: string;
  sku?: string;
  vendorCode?: string;
  barcode?: string;
  title: string;
  description?: string;
  brand?: string;
  category?: CategoryReference;
  images: ProductImage[];
  dimensions?: ProductDimension;
  attributes: ProductAttribute[];
  price?: Money;
  raw: unknown;
}

