import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { NormalizedProduct } from "../src/domain/product.js";
import { TransferJobService } from "../src/modules/jobs/transfer-job-service.js";
import { TransferJobStore } from "../src/modules/jobs/transfer-job-store.js";

class FakeExecutor {
  loadProductsCallCount = 0;

  constructor(private readonly products: NormalizedProduct[]) {}

  async loadProducts() {
    this.loadProductsCallCount += 1;
    return this.products;
  }

  async loadProductPage(input?: { cursor?: { nmID?: number } }) {
    const startIndex = typeof input?.cursor?.nmID === "number" ? input.cursor.nmID : 0;
    const cards = this.products.slice(startIndex, startIndex + 2);
    const nextCursor =
      startIndex + cards.length < this.products.length
        ? { nmID: startIndex + cards.length }
        : undefined;

    return {
      products: cards,
      nextCursor,
      total: this.products.length
    };
  }

  async filterExistingInTarget(batch: NormalizedProduct[]) {
    return {
      newProducts: batch,
      existingExternalIds: []
    };
  }

  async executeProducts(batch: NormalizedProduct[]) {
    return {
      syncResult: {
        sourceMarketplace: "wildberries",
        targetMarketplace: "ozon",
        fetchedCount: batch.length,
        normalizedCount: batch.length,
        autoReadyCount: batch.length,
        suggestedCount: 0,
        blockedCount: 0,
        pushedCount: batch.length,
        failedCount: 0,
        warnings: [],
        normalizedProducts: batch,
        targetPayload: [],
        suggestedItems: [],
        blockedItems: [],
        importItems: batch.map((item, index) => ({
          offerId: item.vendorCode ?? item.externalId,
          productId: index + 1,
          status: "imported",
          errors: []
        }))
      },
      reviewItems: [],
      reviewMessage: undefined,
      acceptedExternalIds: batch.map((item) => item.externalId)
    };
  }
}

class HangingExecutor extends FakeExecutor {
  override async executeProducts(batch: NormalizedProduct[]) {
    const first = batch[0];
    if (first?.externalId === "wb-1") {
      await new Promise(() => undefined);
    }

    return super.executeProducts(batch);
  }
}

class HeavyFallbackExecutor extends FakeExecutor {
  heavyCalls = 0;

  override async executeProducts(
    batch: NormalizedProduct[],
    options?: { lightweightMode?: boolean }
  ) {
    const first = batch[0];
    if (first?.externalId === "wb-1" && !options?.lightweightMode) {
      await new Promise(() => undefined);
    }

    if (first?.externalId === "wb-1" && options?.lightweightMode) {
      this.heavyCalls += 1;
    }

    return super.executeProducts(batch);
  }
}

const products: NormalizedProduct[] = Array.from({ length: 5 }, (_, index) => ({
  sourceMarketplace: "wildberries",
  externalId: `wb-${index + 1}`,
  vendorCode: `SKU-${index + 1}`,
  title: `Product ${index + 1}`,
  images: [],
  attributes: [],
  raw: {}
}));

const tempDir = await mkdtemp(join(tmpdir(), "pere-jobs-"));
const store = new TransferJobStore(join(tempDir, "jobs.json"));
const service = new TransferJobService(new FakeExecutor(products) as never, store, {
  defaultBatchSize: 2,
  maxConcurrentJobs: 1,
  batchDelayMs: 5,
  retryDelayMs: 5,
  maxRetries: 2,
  loadTimeoutMs: 200,
  batchTimeoutMs: 200
});

const job = await service.createWbToOzonJob({
  all: true,
  pushToTarget: true,
  batchSize: 2
});

let finalJob = await service.getJob(job.id);
for (let attempt = 0; attempt < 500; attempt += 1) {
  if (finalJob?.status === "completed" || finalJob?.status === "failed") {
    break;
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  finalJob = await service.getJob(job.id);
}

assert.notEqual(finalJob?.status, "failed", finalJob?.error ?? "job failed");
assert.equal(finalJob?.status, "completed");
assert.equal(finalJob?.progress.totalCount, 5);
assert.equal(finalJob?.progress.processedCount, 5);
assert.equal(finalJob?.progress.pushedCount, 5);
assert.equal(finalJob?.progress.batchCount, 3);
assert.equal(finalJob?.progress.completedBatchCount, 3);
assert.equal(finalJob?.completedExternalIds.length, 5);

const memory = await store.listMemory("wb-to-ozon");
assert.equal(memory.length, 5);

const cleared = await service.clearTransferMemory();
assert.equal(cleared.removedCount, 5);
assert.equal((await store.listMemory("wb-to-ozon")).length, 0);

const resumeDir = await mkdtemp(join(tmpdir(), "pere-jobs-resume-"));
const resumeStore = new TransferJobStore(join(resumeDir, "jobs.json"));
await resumeStore.upsertJob({
  id: "resume-job",
  direction: "wb-to-ozon",
  status: "running",
  createdAt: new Date().toISOString(),
  startedAt: new Date().toISOString(),
  input: {
    all: true,
    pushToTarget: true,
    batchSize: 2
  },
  progress: {
    totalCount: 0,
    processedCount: 0,
    pushedCount: 0,
    failedCount: 0,
    reviewCount: 0,
    skippedCount: 0,
    batchCount: 0,
    completedBatchCount: 0
  },
  completedExternalIds: [],
  failedExternalIds: [],
  skippedExternalIds: [],
  importTaskIds: [],
  warnings: []
});

const resumedService = new TransferJobService(new FakeExecutor(products) as never, resumeStore, {
  defaultBatchSize: 2,
  maxConcurrentJobs: 1,
  batchDelayMs: 5,
  retryDelayMs: 5,
  maxRetries: 2,
  loadTimeoutMs: 200,
  batchTimeoutMs: 200
});
const resumedIds = await resumedService.resumePendingJobs();
assert.deepEqual(resumedIds, ["resume-job"]);

let resumedJob = await resumedService.getJob("resume-job");
for (let attempt = 0; attempt < 500; attempt += 1) {
  if (resumedJob?.status === "completed" || resumedJob?.status === "failed") {
    break;
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  resumedJob = await resumedService.getJob("resume-job");
}

assert.notEqual(resumedJob?.status, "failed", resumedJob?.error ?? "resumed job failed");
assert.equal(resumedJob?.status, "completed");
assert.equal(resumedJob?.progress.processedCount, 5);
assert.equal(resumedJob?.progress.pushedCount, 5);

const timeoutDir = await mkdtemp(join(tmpdir(), "pere-jobs-timeout-"));
const timeoutStore = new TransferJobStore(join(timeoutDir, "jobs.json"));
const timeoutService = new TransferJobService(new HangingExecutor(products) as never, timeoutStore, {
  defaultBatchSize: 2,
  maxConcurrentJobs: 1,
  batchDelayMs: 5,
  retryDelayMs: 5,
  maxRetries: 1,
  loadTimeoutMs: 200,
  batchTimeoutMs: 30
});

const timeoutJob = await timeoutService.createWbToOzonJob({
  all: true,
  pushToTarget: true,
  batchSize: 2
});

let timeoutFinalJob = await timeoutService.getJob(timeoutJob.id);
for (let attempt = 0; attempt < 500; attempt += 1) {
  if (timeoutFinalJob?.status === "completed" || timeoutFinalJob?.status === "failed") {
    break;
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  timeoutFinalJob = await timeoutService.getJob(timeoutJob.id);
}

assert.equal(timeoutFinalJob?.status, "completed");
assert.equal(timeoutFinalJob?.failedExternalIds.includes("wb-1"), true);
assert.equal(timeoutFinalJob?.completedExternalIds.length, 4);
assert.equal(timeoutFinalJob?.progress.failedCount, 1);

const heavyDir = await mkdtemp(join(tmpdir(), "pere-jobs-heavy-"));
const heavyStore = new TransferJobStore(join(heavyDir, "jobs.json"));
const heavyExecutor = new HeavyFallbackExecutor(products);
const heavyService = new TransferJobService(heavyExecutor as never, heavyStore, {
  defaultBatchSize: 1,
  maxConcurrentJobs: 1,
  batchDelayMs: 5,
  retryDelayMs: 5,
  maxRetries: 1,
  loadTimeoutMs: 200,
  batchTimeoutMs: 30
});

const heavyJob = await heavyService.createWbToOzonJob({
  externalIds: ["wb-1"],
  pushToTarget: true,
  batchSize: 1
});

let heavyFinalJob = await heavyService.getJob(heavyJob.id);
for (let attempt = 0; attempt < 500; attempt += 1) {
  if (heavyFinalJob?.status === "completed" || heavyFinalJob?.status === "failed") {
    break;
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  heavyFinalJob = await heavyService.getJob(heavyJob.id);
}

assert.equal(heavyFinalJob?.status, "completed");
assert.equal(heavyFinalJob?.completedExternalIds.includes("wb-1"), true);
assert.equal(heavyFinalJob?.failedExternalIds.includes("wb-1"), false);
assert.equal(heavyExecutor.heavyCalls > 0, true);

const retryDir = await mkdtemp(join(tmpdir(), "pere-jobs-retry-"));
const retryStore = new TransferJobStore(join(retryDir, "jobs.json"));
await retryStore.upsertJob({
  id: "source-job",
  direction: "wb-to-ozon",
  status: "failed",
  createdAt: new Date().toISOString(),
  completedAt: new Date().toISOString(),
  input: {
    externalIds: ["wb-1"],
    pushToTarget: true,
    forceRetry: true
  },
  progress: {
    totalCount: 1,
    processedCount: 1,
    pushedCount: 0,
    failedCount: 1,
    reviewCount: 0,
    skippedCount: 0,
    batchCount: 1,
    completedBatchCount: 1
  },
  completedExternalIds: [],
  failedExternalIds: ["wb-1"],
  skippedExternalIds: [],
  importTaskIds: [],
  warnings: [],
  productSnapshots: {
    "wb-1": {
      ...products[0]!,
      raw: undefined
    }
  }
});

const retryExecutor = new FakeExecutor(products);
const retryService = new TransferJobService(retryExecutor as never, retryStore, {
  defaultBatchSize: 1,
  maxConcurrentJobs: 1,
  batchDelayMs: 5,
  retryDelayMs: 5,
  maxRetries: 1,
  loadTimeoutMs: 200,
  batchTimeoutMs: 200
});

const retryJob = await retryService.createWbToOzonJob({
  externalIds: ["wb-1"],
  pushToTarget: true,
  forceRetry: true,
  batchSize: 1
});

let retryFinalJob = await retryService.getJob(retryJob.id);
for (let attempt = 0; attempt < 500; attempt += 1) {
  if (retryFinalJob?.status === "completed" || retryFinalJob?.status === "failed") {
    break;
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  retryFinalJob = await retryService.getJob(retryJob.id);
}

assert.equal(retryFinalJob?.status, "completed");
assert.equal(retryFinalJob?.completedExternalIds.includes("wb-1"), true);
assert.equal(retryExecutor.loadProductsCallCount, 0);

await rm(tempDir, { recursive: true, force: true });
await rm(resumeDir, { recursive: true, force: true });
await rm(timeoutDir, { recursive: true, force: true });
await rm(heavyDir, { recursive: true, force: true });
await rm(retryDir, { recursive: true, force: true });

console.log("transfer job service smoke test passed");
