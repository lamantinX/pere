export interface CategoryCandidate {
  id: number;
  name: string;
  path: string[];
  descriptionCategoryId?: number;
  confidence: number;
}

export interface ConfirmedCategoryMapping {
  wbCategoryId: string;
  wbCategoryName?: string;
  ozonCategoryId: number;
  ozonCategoryName: string;
  ozonDescriptionCategoryId?: number;
  confidence: number;
  source: "manual-confirmed" | "push-success";
  updatedAt: string;
}

export interface CategoryDecision {
  externalId: string;
  wbCategoryId?: string;
  wbCategoryName?: string;
  status: "auto" | "suggest" | "blocked";
  confidence: number;
  selectedCategory?: {
    id: number;
    name: string;
    descriptionCategoryId?: number;
    source: string;
  };
  candidates: CategoryCandidate[];
  reasons: string[];
}
