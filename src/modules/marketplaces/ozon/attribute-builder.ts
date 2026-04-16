import type { NormalizedProduct } from "../../../domain/product.js";
import type {
  OzonCategoryAttribute,
  OzonDictionaryValue,
  OzonProductPayload
} from "./types.js";

function normalizeName(value: string): string {
  return value.toLowerCase().trim();
}

function normalizeDictionaryText(value: string): string {
  return normalizeName(value)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function toAttributeValue(
  value?: string | number | boolean
): Array<{ value: string; dictionary_value_id?: number }> {
  if (value === undefined || value === null || value === "") {
    return [];
  }

  return [{ value: String(value) }];
}

function toDictionaryAttributeValue(
  value: OzonDictionaryValue
): Array<{ value: string; dictionary_value_id: number }> {
  return [
    {
      value: value.value,
      dictionary_value_id: value.id
    }
  ];
}

function toValueList(
  values: Array<string | number | boolean>
): Array<{ value: string; dictionary_value_id?: number }> {
  return values
    .filter((value) => value !== undefined && value !== null && value !== "")
    .map((value) => ({
      value: String(value)
    }));
}

function getGroupedWbAttributes(
  product: NormalizedProduct
): Map<string, Array<string | number | boolean>> {
  const map = new Map<string, Array<string | number | boolean>>();

  for (const attribute of product.attributes) {
    const key = normalizeName(attribute.key);
    const current = map.get(key) ?? [];
    current.push(attribute.value);
    map.set(key, current);
  }

  return map;
}

function findWbAttributeValues(
  wbAttributes: Map<string, Array<string | number | boolean>>,
  ozonAttributeName: string
): Array<string | number | boolean> {
  const normalizedOzonName = normalizeName(ozonAttributeName);

  for (const [key, values] of wbAttributes.entries()) {
    if (key === normalizedOzonName) {
      return values;
    }
  }

  for (const [key, values] of wbAttributes.entries()) {
    if (key.includes(normalizedOzonName) || normalizedOzonName.includes(key)) {
      return values;
    }
  }

  return [];
}

function scoreTextSimilarity(left: string, right: string): number {
  const a = normalizeDictionaryText(left);
  const b = normalizeDictionaryText(right);

  if (!a || !b) {
    return 0;
  }

  if (a === b) {
    return 1;
  }

  if (a.includes(b) || b.includes(a)) {
    return 0.92;
  }

  const aTokens = new Set(a.split(" ").filter(Boolean));
  const bTokens = new Set(b.split(" ").filter(Boolean));
  let overlap = 0;

  for (const token of aTokens) {
    if (bTokens.has(token)) {
      overlap += 1;
    }
  }

  return Number(
    Math.min(0.89, overlap / Math.max(aTokens.size, bTokens.size, 1)).toFixed(2)
  );
}

function expandDictionaryCandidates(
  attributeName: string,
  wbValues: Array<string | number | boolean>
): string[] {
  const normalizedAttributeName = normalizeName(attributeName);
  const expanded = new Set<string>();

  for (const item of wbValues) {
    const rawValue = String(item).trim();
    if (!rawValue) {
      continue;
    }

    expanded.add(rawValue);

    const normalizedValue = normalizeDictionaryText(rawValue);
    if (normalizedValue && normalizedValue !== rawValue) {
      expanded.add(normalizedValue);
    }

    if (normalizedAttributeName.includes("????")) {
      if (normalizedValue.includes("?????")) {
        expanded.add("?????");
      }

      if (normalizedValue.includes("?????")) {
        expanded.add("???????");
      }
    }

    if (normalizedAttributeName.includes("????????")) {
      if (normalizedValue.includes("??????")) {
        expanded.add("??????");
      }

      if (normalizedValue.includes("?????")) {
        expanded.add("??????");
      }
    }
  }

  return [...expanded];
}

function pickBestDictionaryValue(
  wbValues: Array<string | number | boolean>,
  dictionaryValues: OzonDictionaryValue[]
): OzonDictionaryValue | undefined {
  for (const wbValue of wbValues) {
    const normalizedWbValue = normalizeDictionaryText(String(wbValue));
    const exactMatch = dictionaryValues.find(
      (dictionaryValue) =>
        normalizeDictionaryText(dictionaryValue.value) === normalizedWbValue
    );
    if (exactMatch) {
      return exactMatch;
    }
  }

  let bestMatch: OzonDictionaryValue | undefined;
  let bestScore = 0;

  for (const wbValue of wbValues) {
    const wbText = String(wbValue);

    for (const dictionaryValue of dictionaryValues) {
      const score = scoreTextSimilarity(wbText, dictionaryValue.value);
      if (score > bestScore) {
        bestScore = score;
        bestMatch = dictionaryValue;
      }
    }
  }

  if (bestScore < 0.75) {
    return undefined;
  }

  return bestMatch;
}

function isBrandAttribute(name: string): boolean {
  return (
    name.includes("?????") ||
    name.includes("brand") ||
    name.includes("???????? ?????") ||
    name.includes("?????")
  );
}

function isGenderAttribute(name: string): boolean {
  return name.includes("???") || name.includes("gender");
}

function isRussianSizeAttribute(name: string): boolean {
  return (
    name.includes("?????????? ??????") ||
    name.includes("?????? ru") ||
    name.includes("?????? ??")
  );
}

function isColorAttribute(name: string): boolean {
  return name.includes("???? ??????") || name === "????" || name.includes("color");
}

function isMergeCardsAttribute(name: string): boolean {
  return name.includes("?????????? ?? ????? ????????");
}

function isHazardClassAttribute(name: string): boolean {
  return (
    name.includes("класс опасности товара") ||
    name.includes("hazard class") ||
    name.includes("опасности")
  );
}

function isPurposeAttribute(name: string): boolean {
  return (
    name.includes("РїСЂРµРґРЅР°Р·РЅР°С‡РµРЅРѕ РґР»СЏ") ||
    name.includes("purpose")
  );
}

function isUnitsPerItemAttribute(name: string): boolean {
  return (
    name.includes("РµРґРёРЅРёС† РІ РѕРґРЅРѕРј С‚РѕРІР°СЂРµ") ||
    name.includes("units per item")
  );
}

function inferColorCandidates(product: NormalizedProduct): string[] {
  const haystack = normalizeDictionaryText(
    [
      product.title,
      product.description,
      ...product.attributes.flatMap((attribute) => [attribute.key, String(attribute.value)])
    ]
      .filter(Boolean)
      .join(" ")
  );

  const variants: Array<[string, string[]]> = [
    ["????", ["??????", "??????", "black"]],
    ["???", ["?????", "white"]],
    ["????", ["???????", "red"]],
    ["???", ["?????", "blue"]],
    ["???", ["???????", "???????", "green"]],
    ["????", ["??????", "??????", "yellow"]],
    ["???", ["?????", "grey", "gray"]],
    ["???", ["???????", "pink"]],
    ["??????", ["??????????", "purple"]],
    ["?????", ["?????????", "orange"]]
  ];

  for (const [needle, candidates] of variants) {
    if (haystack.includes(needle)) {
      return candidates;
    }
  }

  return ["??????", "??????", "black", "????????????"];
}

function inferDictionaryFallbackCandidates(
  attributeName: string,
  product: NormalizedProduct
): string[] {
  const name = normalizeName(attributeName);
  const haystack = normalizeDictionaryText(
    [product.title, product.description].filter(Boolean).join(" ")
  );

  if (isGenderAttribute(name)) {
    if (haystack.includes("???")) {
      return ["???????", "??? ??????", "male", "???"];
    }

    if (haystack.includes("???")) {
      return ["???????", "??? ??????", "female", "???"];
    }

    return ["???????", "unisex", "??? ????"];
  }

  if (isRussianSizeAttribute(name)) {
    return ["?????????????", "one size", "??? ???????"];
  }

  if (isMergeCardsAttribute(name)) {
    return ["???", "no", "false"];
  }

  if (isColorAttribute(name)) {
    return inferColorCandidates(product);
  }

  if (isHazardClassAttribute(name)) {
    return ["Не опасен", "неопасный", "безопасный"];
  }

  if (isPurposeAttribute(name)) {
    if (haystack.includes("кош")) {
      return [
        "Кошек",
        "Кошки",
        "Для кошек",
        "Для кошки",
        "Животных",
        "Домашних животных",
        "cats"
      ];
    }

    if (haystack.includes("собак")) {
      return [
        "Собак",
        "Собаки",
        "Для собак",
        "Для собаки",
        "Животных",
        "Домашних животных",
        "dogs"
      ];
    }
  }

  return [];
}

function inferTextFallbackValue(
  attributeName: string,
  product: NormalizedProduct
): string | undefined {
  const name = normalizeName(attributeName);
  const haystack = normalizeDictionaryText(
    [product.title, product.description].filter(Boolean).join(" ")
  );

  if (isGenderAttribute(name)) {
    if (haystack.includes("???")) {
      return "???????";
    }

    if (haystack.includes("???")) {
      return "???????";
    }

    return "???????";
  }

  if (isRussianSizeAttribute(name)) {
    return "?????????????";
  }

  if (isMergeCardsAttribute(name)) {
    return "???";
  }

  if (isColorAttribute(name)) {
    return inferColorCandidates(product)[0];
  }

  if (isHazardClassAttribute(name)) {
    return "Не опасен";
  }

  if (isPurposeAttribute(name)) {
    if (haystack.includes("кош")) {
      return "Для кошек";
    }

    if (haystack.includes("собак")) {
      return "Для собак";
    }
  }

  if (isUnitsPerItemAttribute(name)) {
    return "1 шт";
  }

  return undefined;
}

function pickBrandFallbackValue(
  dictionaryValues: OzonDictionaryValue[],
  universalBrandFallback?: string
): OzonDictionaryValue | undefined {
  const fallbackCandidates = [
    universalBrandFallback,
    "???????",
    "??? ??????",
    "??? ??????",
    "No brand",
    "NoName",
    "Noname"
  ]
    .filter(Boolean)
    .map((item) => String(item));

  for (const candidate of fallbackCandidates) {
    const match = pickBestDictionaryValue([candidate], dictionaryValues);
    if (match) {
      return match;
    }
  }

  return undefined;
}
export async function buildObviousOzonAttributes(
  product: NormalizedProduct,
  attributes: OzonCategoryAttribute[],
  options?: {
    manualOverrides?: Record<string, string[]>;
    selectedCategoryId?: number;
    selectedCategoryName?: string;
    universalBrandFallback?: string;
    knownBrandFallbackValue?: OzonDictionaryValue;
    resolveDictionaryValues?: (
      attribute: OzonCategoryAttribute
    ) => Promise<OzonDictionaryValue[]>;
  }
): Promise<{
  values: OzonProductPayload["attributes"];
  missingRequired: string[];
}> {
  const result: OzonProductPayload["attributes"] = [];
  const missingRequired: string[] = [];
  const wbAttributes = getGroupedWbAttributes(product);

  for (const attribute of attributes) {
    const name = normalizeName(attribute.name);
    const isDictionaryAttribute = Boolean(attribute.dictionary_id && attribute.dictionary_id !== 0);
    const isBrand = isBrandAttribute(name) || attribute.id === 85;
    const isType = name === "???" || attribute.id === 8229;
    const isModelName = name.includes("???????? ??????") || name.includes("?????") || attribute.id === 9048;
    let values: Array<{ value: string; dictionary_value_id?: number }> = [];
    const manualOverride = options?.manualOverrides?.[name];

    if (name.includes("pdf")) {
      continue;
    }

    if (manualOverride && manualOverride.length > 0 && !isDictionaryAttribute) {
      values = toValueList(manualOverride);
    }

    if (
      values.length === 0 &&
      isBrand &&
      options?.knownBrandFallbackValue &&
      (!product.brand || product.brand.trim().length === 0)
    ) {
      values = toDictionaryAttributeValue(options.knownBrandFallbackValue);
    }

    if (values.length === 0 && isDictionaryAttribute && options?.resolveDictionaryValues) {
      try {
        const dictionaryValues = await withTimeout(
          options.resolveDictionaryValues(attribute),
          10_000
        );
        const wbValues = findWbAttributeValues(wbAttributes, attribute.name);
        const explicitBrandValues =
          product.brand && product.brand.trim().length > 0 ? [product.brand] : [];
        const manualValues = manualOverride ?? [];
        const typeValues = isType && options?.selectedCategoryName ? [options.selectedCategoryName] : [];
        const candidateValues = isBrand
          ? [...manualValues, ...explicitBrandValues, ...wbValues]
          : [...manualValues, ...typeValues, ...wbValues];
        const fallbackCandidates = inferDictionaryFallbackCandidates(attribute.name, product);
        const bestMatch = isBrand
          ? pickBestDictionaryValue(
              expandDictionaryCandidates(attribute.name, candidateValues),
              dictionaryValues
            ) ?? pickBrandFallbackValue(dictionaryValues, options.universalBrandFallback)
          : pickBestDictionaryValue(
              expandDictionaryCandidates(attribute.name, [
                ...candidateValues,
                ...fallbackCandidates
              ]),
              dictionaryValues
            );

        if (bestMatch) {
          values = toDictionaryAttributeValue(bestMatch);
        }
      } catch {
        // Do not emit plain text for Ozon dictionary-backed attributes.
      }
    }
    if (values.length === 0 && isBrand && options?.knownBrandFallbackValue) {
      values = toDictionaryAttributeValue(options.knownBrandFallbackValue);
    }

    if (
      values.length === 0 &&
      isType &&
      options?.selectedCategoryId &&
      options.selectedCategoryName
    ) {
      values = [
        {
          value: options.selectedCategoryName,
          dictionary_value_id: options.selectedCategoryId
        }
      ];
    }


    if (values.length === 0 && !isDictionaryAttribute) {
      if (name.includes("?????????") || name.includes("annotation")) {
        values = toAttributeValue(product.description);
      } else if (isBrand) {
        values = toAttributeValue(product.brand || options?.universalBrandFallback || "??? ??????");
      } else if (name.includes("barcode") || name.includes("?????")) {
        values = toAttributeValue(product.barcode);
      } else if (name.includes("????????") || name.includes("name")) {
        values = toAttributeValue(product.title);
      } else if (name.includes("????????") || name.includes("description")) {
        values = toAttributeValue(product.description);
      } else if (
        name.includes("???????") ||
        name.includes("vendor code") ||
        name.includes("offer id")
      ) {
        values = toAttributeValue(product.vendorCode ?? product.externalId);
      } else if (isType) {
        values = toAttributeValue(options?.selectedCategoryName);
      } else if (isModelName) {
        values = toAttributeValue(product.vendorCode ?? product.title);
      } else {
        values = toValueList(findWbAttributeValues(wbAttributes, attribute.name));
        if (values.length === 0) {
          values = toAttributeValue(inferTextFallbackValue(attribute.name, product));
        }
      }
    }

    if (!attribute.is_collection && values.length > 1) {
      values = values.slice(0, 1);
    }

    if (values.length > 0) {
      result.push({
        id: attribute.id,
        values
      });
      continue;
    }

    if (attribute.is_required) {
      missingRequired.push(attribute.name);
    }
  }

  return {
    values: result,
    missingRequired
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Dictionary lookup timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}
