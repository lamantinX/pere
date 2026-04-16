import Fastify from "fastify";
import { AttributeOverrideStore } from "./modules/mapping/attribute-override-store.js";
import { loadConfig } from "./lib/env.js";
import { MappingStore } from "./modules/mapping/mapping-store.js";
import { WbToOzonAutoMapper } from "./modules/mapping/auto-mapper.js";
import { supportedDirections } from "./modules/marketplaces/registry.js";
import { WildberriesAdapter } from "./modules/marketplaces/wildberries/wb-client.js";
import { OzonAdapter } from "./modules/marketplaces/ozon/ozon-client.js";
import { TransferJobStore } from "./modules/jobs/transfer-job-store.js";
import { TransferJobService } from "./modules/jobs/transfer-job-service.js";
import { OpenRouterMarketplaceAgent } from "./modules/agent/openrouter-agent.js";
import { WbToOzonExecutor } from "./modules/sync/wb-to-ozon-executor.js";
import { WildberriesToOzonService } from "./modules/sync/wb-to-ozon-service.js";

export function buildApp() {
  const config = loadConfig();
  const app = Fastify({
    logger: {
      level: config.logLevel,
      transport:
        process.env.NODE_ENV === "production"
          ? undefined
          : {
              target: "pino-pretty",
              options: {
                colorize: true
              }
            }
    }
  });

  const wbAdapter = new WildberriesAdapter(config.wildberries);
  const ozonAdapter = new OzonAdapter({
    ...config.ozon,
    lookupCachePath: config.mapping.lookupCachePath,
    dictionaryCacheTtlMs: config.mapping.dictionaryCacheTtlMs
  });
  const mappingStore = new MappingStore(config.mapping.storePath);
  const attributeOverrideStore = new AttributeOverrideStore(
    config.mapping.attributeOverrideStorePath
  );
  const autoMapper = new WbToOzonAutoMapper(ozonAdapter, mappingStore);
  const executor = new WbToOzonExecutor(
    wbAdapter,
    ozonAdapter,
    autoMapper,
    attributeOverrideStore,
    {
      universalBrandFallback: config.mapping.universalBrandFallback
    }
  );
  const syncService = new WildberriesToOzonService(
    wbAdapter,
    ozonAdapter,
    autoMapper,
    attributeOverrideStore,
    {
      universalBrandFallback: config.mapping.universalBrandFallback
    }
  );
  const jobStore = new TransferJobStore(config.jobs.storePath);
  const jobService = new TransferJobService(executor, jobStore, {
    defaultBatchSize: config.jobs.defaultBatchSize,
    maxConcurrentJobs: config.jobs.maxConcurrentJobs,
    batchDelayMs: config.jobs.batchDelayMs,
    retryDelayMs: config.jobs.retryDelayMs,
    maxRetries: config.jobs.maxRetries,
    loadTimeoutMs: config.jobs.loadTimeoutMs,
    batchTimeoutMs: config.jobs.batchTimeoutMs
  });
  const agent = new OpenRouterMarketplaceAgent(
    config.openRouter,
    jobService,
    autoMapper,
    attributeOverrideStore,
    executor
  );

  app.get("/health", async () => ({
    status: "ok"
  }));

  app.get("/api/v1/marketplaces", async () => ({
    directions: supportedDirections
  }));

  app.post("/api/v1/transform/wb-to-ozon", async (request) => {
    const body = (request.body ?? {}) as {
      limit?: number;
      includeRaw?: boolean;
      all?: boolean;
      externalIds?: string[];
      wbCategoryId?: string;
      wbCategoryName?: string;
      dateFrom?: string;
      dateTo?: string;
      dateField?: "createdAt" | "updatedAt";
    };
    const result = await executor.execute({
      limit: body.limit,
      includeRaw: body.includeRaw,
      pushToTarget: false,
      all: body.all,
      externalIds: body.externalIds,
      wbCategoryId: body.wbCategoryId,
      wbCategoryName: body.wbCategoryName,
      dateFrom: body.dateFrom,
      dateTo: body.dateTo,
      dateField: body.dateField
    });

    return {
      ...result.syncResult,
      reviewItems: result.reviewItems,
      reviewMessage: result.reviewMessage
    };
  });

  app.post("/api/v1/mapping/wb-to-ozon/suggest", async (request) => {
    const body = (request.body ?? {}) as {
      limit?: number;
      all?: boolean;
      externalIds?: string[];
      wbCategoryId?: string;
      wbCategoryName?: string;
      dateFrom?: string;
      dateTo?: string;
      dateField?: "createdAt" | "updatedAt";
    };
    const rawProducts = await wbAdapter.listProducts({
      limit: body.limit,
      all: body.all,
      externalIds: body.externalIds,
      wbCategoryId: body.wbCategoryId,
      wbCategoryName: body.wbCategoryName,
      dateFrom: body.dateFrom,
      dateTo: body.dateTo,
      dateField: body.dateField
    });
    const normalizedProducts = wbAdapter.normalizeProducts(rawProducts).map((product) => ({
      ...product,
      raw: undefined
    }));
    const decisions = await autoMapper.resolveProducts(normalizedProducts);

    return {
      items: decisions
    };
  });

  app.post("/api/v1/mapping/wb-to-ozon/confirm", async (request) => {
    const body = (request.body ?? {}) as {
      wbCategoryId: string;
      wbCategoryName?: string;
      ozonCategoryId: number;
      ozonCategoryName: string;
      ozonDescriptionCategoryId?: number;
      confidence?: number;
    };

    await autoMapper.rememberConfirmedMapping({
      wbCategoryId: body.wbCategoryId,
      wbCategoryName: body.wbCategoryName,
      ozonCategoryId: body.ozonCategoryId,
      ozonCategoryName: body.ozonCategoryName,
      ozonDescriptionCategoryId: body.ozonDescriptionCategoryId,
      confidence: body.confidence,
      source: "manual-confirmed"
    });

    return {
      status: "stored"
    };
  });

  app.post("/api/v1/overrides/wb-to-ozon/attribute", async (request) => {
    const body = (request.body ?? {}) as {
      externalId: string;
      attributeName: string;
      values: string[];
    };

    await attributeOverrideStore.upsert({
      externalId: body.externalId,
      attributeName: body.attributeName,
      values: body.values,
      updatedAt: new Date().toISOString()
    });

    return {
      status: "stored"
    };
  });

  app.post("/api/v1/jobs/memory/clear", async (request) => {
    const body = (request.body ?? {}) as {
      direction?: "wb-to-ozon";
    };

    return jobService.clearTransferMemory(body.direction ?? "wb-to-ozon");
  });

  app.post("/api/v1/ozon/import-status", async (request) => {
    const body = (request.body ?? {}) as {
      taskId: string;
    };

    const result = await ozonAdapter.getImportInfo(body.taskId);

    return {
      taskId: body.taskId,
      result
    };
  });

  app.post("/api/v1/sync/wb-to-ozon", async (request) => {
    const body = (request.body ?? {}) as {
      limit?: number;
      pushToTarget?: boolean;
      includeRaw?: boolean;
      all?: boolean;
      externalIds?: string[];
      wbCategoryId?: string;
      wbCategoryName?: string;
      dateFrom?: string;
      dateTo?: string;
      dateField?: "createdAt" | "updatedAt";
    };
    const result = await syncService.run({
      limit: body.limit,
      includeRaw: body.includeRaw,
      pushToTarget: body.pushToTarget ?? false,
      all: body.all,
      externalIds: body.externalIds,
      wbCategoryId: body.wbCategoryId,
      wbCategoryName: body.wbCategoryName,
      dateFrom: body.dateFrom,
      dateTo: body.dateTo,
      dateField: body.dateField
    });

    return result;
  });

  app.post("/api/v1/jobs/wb-to-ozon", async (request) => {
    const body = (request.body ?? {}) as {
      limit?: number;
      pushToTarget?: boolean;
      includeRaw?: boolean;
      all?: boolean;
      externalIds?: string[];
      wbCategoryId?: string;
      wbCategoryName?: string;
      dateFrom?: string;
      dateTo?: string;
      dateField?: "createdAt" | "updatedAt";
      batchSize?: number;
      forceRetry?: boolean;
    };
    const job = await jobService.createWbToOzonJob({
      limit: body.limit,
      includeRaw: body.includeRaw,
      pushToTarget: body.pushToTarget ?? false,
      all: body.all,
      externalIds: body.externalIds,
      wbCategoryId: body.wbCategoryId,
      wbCategoryName: body.wbCategoryName,
      dateFrom: body.dateFrom,
      dateTo: body.dateTo,
      dateField: body.dateField,
      batchSize: body.batchSize,
      forceRetry: body.forceRetry
    });

    return job;
  });

  app.get("/api/v1/jobs/:id", async (request, reply) => {
    const params = request.params as { id: string };
    const job = jobService.getJob(params.id);
    if (!job) {
      reply.code(404);
      return {
        message: "Job not found"
      };
    }

    return job;
  });

  app.post("/api/v1/jobs/:id/resume", async (request, reply) => {
    const params = request.params as { id: string };
    const job = await jobService.resumeJob(params.id);
    if (!job) {
      reply.code(404);
      return {
        message: "Job not found"
      };
    }

    return job;
  });

  app.post("/api/v1/agent/chat", async (request) => {
    const body = (request.body ?? {}) as {
      message: string;
      maxSteps?: number;
    };

    return agent.run({
      message: body.message,
      maxSteps: body.maxSteps
    });
  });

  return { app, config, jobService };
}
