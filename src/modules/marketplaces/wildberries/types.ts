export interface WildberriesCard {
  nmID: number;
  vendorCode?: string;
  title?: string;
  brand?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  subjectName?: string;
  subjectID?: number;
  dimensions?: {
    width?: number;
    height?: number;
    length?: number;
    weightBrutto?: number;
  };
  sizes?: Array<{
    skus?: string[];
    price?: number;
  }>;
  photos?: Array<{
    big?: string;
    tm?: string;
  }>;
  characteristics?: Array<{
    name?: string;
    value?:
      | Array<string | number | boolean>
      | string
      | number
      | boolean;
  }>;
}

export interface WildberriesPriceSize {
  sizeID?: number;
  price?: number;
  discountedPrice?: number;
  clubDiscountedPrice?: number;
  techSizeName?: string;
}

export interface WildberriesPriceItem {
  nmID: number;
  vendorCode?: string;
  currencyIsoCode4217?: string;
  sizes?: WildberriesPriceSize[];
}

export interface WildberriesPricesResponse {
  data?: {
    listGoods?: WildberriesPriceItem[];
  };
  error?: boolean;
  errorText?: string;
}

export interface WildberriesPublicDetailSize {
  price?: {
    product?: number;
    basic?: number;
  };
}

export interface WildberriesPublicDetail {
  id?: number;
  salePriceU?: number;
  priceU?: number;
  sizes?: WildberriesPublicDetailSize[];
}

export interface WildberriesPublicDetailsResponse {
  products?: WildberriesPublicDetail[];
}

export interface WildberriesCardsResponse {
  cards?: WildberriesCard[];
  cursor?: {
    total?: number;
    updatedAt?: string;
    nmID?: number;
  };
}

export interface WildberriesCardsCursor {
  updatedAt?: string;
  nmID?: number;
}

export interface WildberriesCardsListResponse {
  cards: WildberriesCard[];
  nextCursor?: WildberriesCardsCursor;
  total: number;
}

export function parseWildberriesCardsResponse(
  response: WildberriesCardsResponse
): WildberriesCardsListResponse {
  const cards = response.cards ?? [];
  const cursor = response.cursor;
  const hasCursor =
    typeof cursor?.updatedAt === "string" &&
    typeof cursor?.nmID === "number";

  return {
    cards,
    nextCursor: hasCursor
      ? {
          updatedAt: cursor.updatedAt!,
          nmID: cursor.nmID!
        }
      : undefined,
    total: cursor?.total ?? cards.length
  };
}
