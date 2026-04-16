import { readFileSync } from "node:fs";

export interface AppConfig {
  host: string;
  port: number;
  logLevel: string;
  mapping: {
    storePath: string;
    lookupCachePath: string;
    attributeOverrideStorePath: string;
    dictionaryCacheTtlMs: number;
    universalBrandFallback: string;
  };
  jobs: {
    storePath: string;
    defaultBatchSize: number;
    maxConcurrentJobs: number;
    batchDelayMs: number;
    retryDelayMs: number;
    maxRetries: number;
    loadTimeoutMs: number;
    batchTimeoutMs: number;
  };
  wildberries: {
    apiBaseUrl: string;
    pricesApiBaseUrl: string;
    apiToken?: string;
    pricesApiToken?: string;
    contentRequestIntervalMs: number;
    contentRetryDelayMs: number;
    contentMaxRetries: number;
  };
  ozon: {
    apiBaseUrl: string;
    clientId?: string;
    apiKey?: string;
    requestIntervalMs: number;
    retryDelayMs: number;
    maxRetries: number;
  };
  openRouter: {
    apiBaseUrl: string;
    apiKey?: string;
    model: string;
    appUrl?: string;
    appName?: string;
  };
}

function getRequiredNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Environment variable ${name} must be a number`);
  }

  return value;
}

function loadDotEnv(filePath = ".env"): void {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const separatorIndex = line.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    if (!key || process.env[key] !== undefined) {
      continue;
    }

    let value = line.slice(separatorIndex + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    process.env[key] = value;
  }
}

export function loadConfig(): AppConfig {
  loadDotEnv();

  return {
    host: process.env.HOST ?? "0.0.0.0",
    port: getRequiredNumber("PORT", 3000),
    logLevel: process.env.LOG_LEVEL ?? "info",
    mapping: {
      storePath: process.env.MAPPING_STORE_PATH ?? "./data/wb-ozon-category-mappings.json",
      lookupCachePath: process.env.LOOKUP_CACHE_PATH ?? "./data/ozon-lookup-cache.json",
      attributeOverrideStorePath:
        process.env.ATTRIBUTE_OVERRIDE_STORE_PATH ?? "./data/manual-attribute-overrides.json",
      dictionaryCacheTtlMs: getRequiredNumber("DICTIONARY_CACHE_TTL_MS", 3_600_000),
      universalBrandFallback: process.env.UNIVERSAL_BRAND_FALLBACK ?? "Игрушка"
    },
    jobs: {
      storePath: process.env.JOB_STORE_PATH ?? "./data/transfer-jobs.json",
      defaultBatchSize: getRequiredNumber("JOB_BATCH_SIZE", 100),
      maxConcurrentJobs: getRequiredNumber("JOB_MAX_CONCURRENT", 3),
      batchDelayMs: getRequiredNumber("JOB_BATCH_DELAY_MS", 1_500),
      retryDelayMs: getRequiredNumber("JOB_RETRY_DELAY_MS", 10_000),
      maxRetries: getRequiredNumber("JOB_MAX_RETRIES", 3),
      loadTimeoutMs: getRequiredNumber("JOB_LOAD_TIMEOUT_MS", 120_000),
      batchTimeoutMs: getRequiredNumber("JOB_BATCH_TIMEOUT_MS", 180_000)
    },
    wildberries: {
      apiBaseUrl: process.env.WB_API_BASE_URL ?? "https://content-api.wildberries.ru",
      pricesApiBaseUrl:
        process.env.WB_PRICES_API_BASE_URL ?? "https://discounts-prices-api.wildberries.ru",
      apiToken: process.env.WB_API_TOKEN,
      pricesApiToken: process.env.WB_PRICES_API_TOKEN ?? process.env.WB_API_TOKEN,
      contentRequestIntervalMs: getRequiredNumber("WB_CONTENT_REQUEST_INTERVAL_MS", 1_200),
      contentRetryDelayMs: getRequiredNumber("WB_CONTENT_RETRY_DELAY_MS", 2_000),
      contentMaxRetries: getRequiredNumber("WB_CONTENT_MAX_RETRIES", 5)
    },
    ozon: {
      apiBaseUrl: process.env.OZON_API_BASE_URL ?? "https://api-seller.ozon.ru",
      clientId: process.env.OZON_CLIENT_ID,
      apiKey: process.env.OZON_API_KEY,
      requestIntervalMs: getRequiredNumber("OZON_REQUEST_INTERVAL_MS", 1_200),
      retryDelayMs: getRequiredNumber("OZON_RETRY_DELAY_MS", 4_000),
      maxRetries: getRequiredNumber("OZON_MAX_RETRIES", 6)
    },
    openRouter: {
      apiBaseUrl: process.env.OPENROUTER_API_BASE_URL ?? "https://openrouter.ai/api/v1",
      apiKey: process.env.OPENROUTER_API_KEY,
      model: process.env.OPENROUTER_MODEL ?? "openrouter/auto",
      appUrl: process.env.OPENROUTER_APP_URL,
      appName: process.env.OPENROUTER_APP_NAME ?? "pere-marketplace-bridge"
    }
  };
}
