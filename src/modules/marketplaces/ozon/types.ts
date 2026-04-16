export interface OzonProductPayload {
  offer_id: string;
  name: string;
  description?: string;
  price?: string;
  currency_code?: string;
  barcode?: string;
  primary_image?: string;
  images?: string[];
  width?: number;
  height?: number;
  depth?: number;
  weight?: number;
  category_id: number;
  type_id?: number;
  description_category_id?: number;
  attributes: Array<{
    id: number;
    values: Array<{
      value: string;
      dictionary_value_id?: number;
    }>;
  }>;
}

export interface OzonImportResponse {
  result?: {
    task_id?: number | string;
  };
}

export interface OzonImportInfoResponse {
  result?: {
    items?: Array<{
      offer_id?: string;
      product_id?: number;
      status?: string;
      errors?: Array<{
        code?: string;
        message?: string;
      }>;
    }>;
    total?: number;
  };
}

export interface OzonProductInfoListResponse {
  items?: Array<{
    id?: number;
    offer_id?: string;
    is_archived?: boolean;
    description_category_id?: number;
    type_id?: number;
    statuses?: {
      is_created?: boolean;
      validation_status?: string;
      status_name?: string;
    };
  }>;
}

export interface OzonCategoryNode {
  category_id: number;
  title: string;
  description_category_id?: number;
  type_name?: string;
  type_id?: number;
  description?: string;
  category_name?: string;
  children?: OzonCategoryNode[];
}

export interface OzonCategoryAttribute {
  id: number;
  name: string;
  is_required?: boolean;
  is_collection?: boolean;
  dictionary_id?: number;
}

export interface OzonDictionaryValue {
  id: number;
  value: string;
}
