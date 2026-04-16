import { randomUUID } from "node:crypto";
import type { NormalizedProduct } from "../../domain/product.js";
import { HttpError } from "../../lib/http.js";
import type { SyncOptions } from "../marketplaces/contracts.js";
import type { WildberriesCardsCursor } from "../marketplaces/wildberries/types.js";
import { TransferJobStore, type TransferJobRecord } from "./transfer-job-store.js";
import type { WbToOzonExecutionResult } from "../sync/wb-to-ozon-executor.js";
import { WbToOzonExecutor } from "../sync/wb-to-ozon-executor.js";

interface TransferJobServiceOptions {
  defaultBatchSize: number;
  batchDelayMs: number;
  retryDelayMs: number;
  maxRetries: number;
  loadTimeoutMs: number;
  batchTimeoutMs: number;
  maxConcurrentJobs: number;
}

interface BatchExecutionAggregate {
  results: WbToOzonExecutionResult[];
  failedExternalIds: string[];
  errors: string[];
}

export class TransferJobService {
  private readonly runningJobs = new Map<string, Promise<void>>();
  private readonly queuedJobs: string[] = [];
  private readonly queuedJobIds = new Set<string>();

  constructor(
    private readonly wbToOzonExecutor: WbToOzonExecutor,
    private readonly store: TransferJobStore,
    private readonly options: TransferJobServiceOptions
  ) {}

  async createWbToOzonJob(input: SyncOptions): Promise<TransferJobRecord> {
    const job: TransferJobRecord = {
      id: randomUUID(),
      direction: "wb-to-ozon",
      status: "queued",
      createdAt: new Date().toISOString(),
      input,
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
    };

    await this.store.upsertJob(job);
    this.startProcessing(job.id);
    return (await this.store.getJob(job.id)) ?? job;
  }

  async getJob(id: string): Promise<TransferJobRecord | undefined> {
    return this.store.getJob(id);
  }

  async resumeJob(id: string): Promise<TransferJobRecord | undefined> {
    const job = await this.store.getJob(id);
    if (!job) {
      return undefined;
    }

    this.startProcessing(id);
    return job;
  }

  async resumePendingJobs(): Promise<string[]> {
    const jobs = await this.store.listJobs();
    const resumableJobs = jobs
      .filter((job) => job.status === "queued" || job.status === "running")
      .sort((left, right) => {
        const leftTs = Date.parse(left.startedAt ?? left.createdAt);
        const rightTs = Date.parse(right.startedAt ?? right.createdAt);
        return rightTs - leftTs;
      });

    const resumableIds = resumableJobs.map((job) => job.id);

    for (const id of resumableIds) {
      this.startProcessing(id);
    }

    return resumableIds;
  }

  async clearTransferMemory(direction: "wb-to-ozon" = "wb-to-ozon"): Promise<{
    direction: "wb-to-ozon";
    removedCount: number;
  }> {
    const removedCount = await this.store.clearMemory(direction);
    return {
      direction,
      removedCount
    };
  }

  private startProcessing(id: string): void {
    if (this.runningJobs.has(id)) {
      return;
    }

    if (this.queuedJobIds.has(id)) {
      return;
    }

    this.queuedJobs.push(id);
    this.queuedJobIds.add(id);
    this.scheduleNext();
  }

  private scheduleNext(): void {
    while (
      this.runningJobs.size < Math.max(1, this.options.maxConcurrentJobs) &&
      this.queuedJobs.length > 0
    ) {
      const nextId = this.queuedJobs.shift();
      if (!nextId) {
        return;
      }

      this.queuedJobIds.delete(nextId);

      const promise = this.processJob(nextId)
        .catch(() => undefined)
        .finally(() => {
          this.runningJobs.delete(nextId);
          this.scheduleNext();
        });
      this.runningJobs.set(nextId, promise);
    }
  }

  private async processJob(id: string): Promise<void> {
    let job = await this.store.getJob(id);
    if (!job) {
      return;
    }

    job = {
      ...job,
      status: "running",
      startedAt: job.startedAt ?? new Date().toISOString(),
      error: undefined
    };
    await this.store.upsertJob(job);

    try {
      const activeJob = job;
      const memory = activeJob.input.forceRetry ? [] : await this.store.listMemory("wb-to-ozon");
      const alreadyTransferred = new Set(memory.map((item) => item.externalId));
      const completed = new Set(activeJob.completedExternalIds);
      const failed = new Set(activeJob.failedExternalIds);
      const skipped = new Set(activeJob.skippedExternalIds);
      activeJob.productSnapshots ??= {};

      if (job.input.all && !job.input.externalIds?.length) {
        await this.processAllJobIncrementally(job, {
          completed,
          failed,
          skipped,
          alreadyTransferred
        });
        return;
      }

      const allProducts = await withTimeout(
        this.loadJobProducts(job, {
          completed,
          failed,
          skipped,
          alreadyTransferred
        }),
        this.options.loadTimeoutMs,
        `Job product loading timed out after ${this.options.loadTimeoutMs} ms`
      );

      const remainingProducts = allProducts.filter(
        (product) =>
          !completed.has(product.externalId) &&
          !failed.has(product.externalId) &&
          !skipped.has(product.externalId)
      );

      job.progress.totalCount = allProducts.length;
      job.skippedExternalIds = [...skipped];
      job.progress.skippedCount = skipped.size;

      const batchSize = Math.max(1, job.input.batchSize ?? this.options.defaultBatchSize);
      const batches = chunk(remainingProducts, batchSize);
      job.progress.batchCount = batches.length;
      await this.store.upsertJob(job);

      for (let index = 0; index < batches.length; index += 1) {
        const batch = batches[index] ?? [];
        job = (await this.store.getJob(id)) ?? job;
        job.status = "running";
        job.progress.currentBatch = index + 1;
        await this.store.upsertJob(job);

        const batchExecution = await this.executeBatchResilient(job, batch);

        for (const result of batchExecution.results) {
          for (const externalId of result.acceptedExternalIds) {
            completed.add(externalId);
          }

          for (const reviewItem of result.reviewItems) {
            failed.add(reviewItem.externalId);
          }

          for (const blockedItem of result.syncResult.blockedItems) {
            failed.add(blockedItem.externalId);
          }

      if (result.syncResult.importTaskId) {
        job.importTaskIds = [
          ...new Set([...(job.importTaskIds ?? []), result.syncResult.importTaskId])
        ];
      }

          job.reviewItems = [...(job.reviewItems ?? []), ...result.reviewItems];
          job.warnings = [...(job.warnings ?? []), ...result.syncResult.warnings];

          if (job.input.pushToTarget) {
            const importItemByOfferId = new Map(
              (result.syncResult.importItems ?? []).map((item) => [item.offerId, item])
            );
            for (const product of batch) {
              if (!result.acceptedExternalIds.includes(product.externalId)) {
                continue;
              }

              const offerId = product.vendorCode ?? product.externalId;
              const importItem = importItemByOfferId.get(offerId);
              await this.store.rememberTransfer({
                direction: "wb-to-ozon",
                externalId: product.externalId,
                offerId,
                productId: importItem?.productId,
                transferredAt: new Date().toISOString(),
                jobId: job.id
              });
            }
          }
        }

      for (const externalId of batchExecution.failedExternalIds) {
        const failedProduct = batch.find((item) => item.externalId === externalId);
        if (failedProduct) {
          job.productSnapshots ??= {};
          job.productSnapshots[externalId] = toStoredProductSnapshot(failedProduct);
        }
        failed.add(externalId);
      }

        if (batchExecution.errors.length > 0) {
          job.warnings = [...(job.warnings ?? []), ...batchExecution.errors];
        }

        job.reviewMessage = buildCombinedReviewMessage(job.reviewItems);
        job.completedExternalIds = [...completed];
        job.failedExternalIds = [...failed];
        job.progress.processedCount = completed.size + failed.size + skipped.size;
        job.progress.pushedCount = sumNumbers(
          batchExecution.results.map((result) => result.syncResult.pushedCount),
          job.progress.pushedCount
        );
        job.progress.reviewCount = (job.reviewItems ?? []).length;
        job.progress.failedCount = failed.size;
        job.progress.completedBatchCount = index + 1;

        await this.store.upsertJob(job);

        if (index < batches.length - 1) {
          await delay(this.options.batchDelayMs);
        }
      }

      job = (await this.store.getJob(id)) ?? job;
      job.status = (job.reviewItems ?? []).length > 0 ? "needs_review" : "completed";
      job.completedAt = new Date().toISOString();
      delete job.progress.currentBatch;
      await this.store.upsertJob(job);
    } catch (error) {
      job = (await this.store.getJob(id)) ?? job;
      job.status = "failed";
      job.completedAt = new Date().toISOString();
      job.error = error instanceof Error ? error.message : String(error);
      await this.store.upsertJob(job);
    }
  }

  private async processAllJobIncrementally(
    job: TransferJobRecord,
    state: {
      completed: Set<string>;
      failed: Set<string>;
      skipped: Set<string>;
      alreadyTransferred: Set<string>;
    }
  ): Promise<void> {
    let cursor: WildberriesCardsCursor | undefined;
    let pageNumber = 0;
    let batchNumber = job.progress.completedBatchCount;
    let pendingProducts: NormalizedProduct[] = [];
    let activeJob = job;
    const batchSize = this.getJobBatchSize(job);
    const pageSize = this.getJobPageSize(job);
    const seenCursorKeys = new Set<string>();

    while (true) {
      const page = await withTimeout(
        this.wbToOzonExecutor.loadProductPage({
          limit: pageSize,
          wbCategoryId: job.input.wbCategoryId,
          wbCategoryName: job.input.wbCategoryName,
          dateFrom: job.input.dateFrom,
          dateTo: job.input.dateTo,
          dateField: job.input.dateField,
          includeRaw: job.input.includeRaw,
          cursor
        }),
        this.options.loadTimeoutMs,
        `Job product loading timed out after ${this.options.loadTimeoutMs} ms`
      );

      pageNumber += 1;
      activeJob = (await this.store.getJob(job.id)) ?? activeJob;
      activeJob.status = "running";
      activeJob.progress.totalCount = Math.max(activeJob.progress.totalCount, page.total);
      await this.store.upsertJob(activeJob);
      this.markRememberedAsSkipped(page.products, state);

      const availableProducts = this.filterActiveProducts(page.products, state);
      pendingProducts.push(...availableProducts);

      while (pendingProducts.length >= batchSize) {
        const nextBatch = pendingProducts.splice(0, batchSize);
        batchNumber += 1;
        activeJob = await this.processPreparedBatch(activeJob, nextBatch, state, batchNumber, pageNumber);
      }

      cursor = page.nextCursor;
      const cursorKey = cursor ? `${cursor.updatedAt ?? ""}:${cursor.nmID ?? ""}` : "";
      if (!cursor || seenCursorKeys.has(cursorKey) || shouldStopDatePagedScan(job, page.nextCursor)) {
        break;
      }

      seenCursorKeys.add(cursorKey);
    }

    if (pendingProducts.length > 0) {
      batchNumber += 1;
      activeJob = await this.processPreparedBatch(
        activeJob,
        pendingProducts,
        state,
        batchNumber,
        pageNumber
      );
    }

    activeJob = (await this.store.getJob(job.id)) ?? activeJob;
    activeJob.status = (activeJob.reviewItems ?? []).length > 0 ? "needs_review" : "completed";
    activeJob.completedAt = new Date().toISOString();
    delete activeJob.progress.currentBatch;
    await this.store.upsertJob(activeJob);
  }

  private async processPreparedBatch(
    job: TransferJobRecord,
    batch: NormalizedProduct[],
    state: {
      completed: Set<string>;
      failed: Set<string>;
      skipped: Set<string>;
    },
    batchNumber: number,
    pageNumber: number
  ): Promise<TransferJobRecord> {
    let activeJob = (await this.store.getJob(job.id)) ?? job;
    activeJob.status = "running";
    activeJob.progress.currentBatch = batchNumber;
    activeJob.progress.batchCount = Math.max(activeJob.progress.batchCount, batchNumber);
    await this.store.upsertJob(activeJob);

    let freshProducts: NormalizedProduct[];
    if (this.isFastCatalogRun(activeJob)) {
      freshProducts = batch;
    } else {
      try {
        freshProducts = await withTimeout(
          this.excludeExistingInTarget(batch, state.skipped),
          this.options.batchTimeoutMs,
          `Batch target existence check timed out after ${this.options.batchTimeoutMs} ms`
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        activeJob.warnings = [
          ...(activeJob.warnings ?? []),
          `page ${pageNumber}, batch ${batchNumber}: ${message}. Continuing without target pre-check.`
        ];
        freshProducts = batch;
      }
    }
    if (freshProducts.length === 0) {
      activeJob.completedExternalIds = [...state.completed];
      activeJob.failedExternalIds = [...state.failed];
      activeJob.skippedExternalIds = [...state.skipped];
      activeJob.progress.processedCount =
        state.completed.size + state.failed.size + state.skipped.size;
      activeJob.progress.skippedCount = state.skipped.size;
      activeJob.progress.failedCount = state.failed.size;
      activeJob.progress.reviewCount = (activeJob.reviewItems ?? []).length;
      activeJob.progress.completedBatchCount = batchNumber;
      await this.store.upsertJob(activeJob);
      return activeJob;
    }

    const batchExecution = await this.executeBatchResilient(activeJob, freshProducts);

    for (const result of batchExecution.results) {
      for (const externalId of result.acceptedExternalIds) {
        state.completed.add(externalId);
      }

      for (const reviewItem of result.reviewItems) {
        state.failed.add(reviewItem.externalId);
      }

      for (const blockedItem of result.syncResult.blockedItems) {
        state.failed.add(blockedItem.externalId);
      }

      if (result.syncResult.importTaskId) {
        activeJob.importTaskIds = [
          ...new Set([...(activeJob.importTaskIds ?? []), result.syncResult.importTaskId])
        ];
      }

      activeJob.reviewItems = [...(activeJob.reviewItems ?? []), ...result.reviewItems];
      activeJob.warnings = [...(activeJob.warnings ?? []), ...result.syncResult.warnings];
      activeJob.productSnapshots ??= {};

      for (const externalId of result.acceptedExternalIds) {
        const acceptedProduct = freshProducts.find((item) => item.externalId === externalId);
        if (acceptedProduct) {
          activeJob.productSnapshots[externalId] = toStoredProductSnapshot(acceptedProduct);
        }
      }

      for (const reviewItem of result.reviewItems) {
        const reviewProduct = freshProducts.find((item) => item.externalId === reviewItem.externalId);
        if (reviewProduct) {
          activeJob.productSnapshots[reviewItem.externalId] = toStoredProductSnapshot(reviewProduct);
        }
      }

      if (activeJob.input.pushToTarget) {
        const importItemByOfferId = new Map(
          (result.syncResult.importItems ?? []).map((item) => [item.offerId, item])
        );

        for (const product of freshProducts) {
          if (!result.acceptedExternalIds.includes(product.externalId)) {
            continue;
          }

          const offerId = product.vendorCode ?? product.externalId;
          const importItem = importItemByOfferId.get(offerId);
          await this.store.rememberTransfer({
            direction: "wb-to-ozon",
            externalId: product.externalId,
            offerId,
            productId: importItem?.productId,
            transferredAt: new Date().toISOString(),
            jobId: activeJob.id
          });
        }
      }
    }

    for (const externalId of batchExecution.failedExternalIds) {
      const failedProduct = freshProducts.find((item) => item.externalId === externalId);
      if (failedProduct) {
        activeJob.productSnapshots ??= {};
        activeJob.productSnapshots[externalId] = toStoredProductSnapshot(failedProduct);
      }
      state.failed.add(externalId);
    }

    if (batchExecution.errors.length > 0) {
      const pageContext = batchExecution.errors.map((error) => `page ${pageNumber}, batch ${batchNumber}: ${error}`);
      activeJob.warnings = [...(activeJob.warnings ?? []), ...pageContext];
    }

    activeJob.reviewMessage = buildCombinedReviewMessage(activeJob.reviewItems);
    activeJob.completedExternalIds = [...state.completed];
    activeJob.failedExternalIds = [...state.failed];
    activeJob.skippedExternalIds = [...state.skipped];
    activeJob.progress.processedCount =
      state.completed.size + state.failed.size + state.skipped.size;
    activeJob.progress.pushedCount = sumNumbers(
      batchExecution.results.map((result) => result.syncResult.pushedCount),
      activeJob.progress.pushedCount
    );
    activeJob.progress.reviewCount = (activeJob.reviewItems ?? []).length;
    activeJob.progress.failedCount = state.failed.size;
    activeJob.progress.skippedCount = state.skipped.size;
    activeJob.progress.completedBatchCount = batchNumber;
    await this.store.upsertJob(activeJob);

    return activeJob;
  }

  private async executeBatchWithRetry(job: TransferJobRecord, batch: NormalizedProduct[]) {
    let attempt = 0;
    let lastError: unknown;
    const fastCatalogRun = this.isFastCatalogRun(job);
    const slowLaneRetryRun = this.isSlowLaneRetryRun(job);
    const singleItemBatch =
      batch.length === 1 && this.options.batchTimeoutMs >= 10_000;
    const maxAttempts = slowLaneRetryRun || singleItemBatch
      ? Math.max(this.options.maxRetries, 5)
      : fastCatalogRun
        ? 1
        : this.options.maxRetries;
    const batchTimeoutMs = slowLaneRetryRun
      ? 0
      : singleItemBatch
      ? Math.max(this.options.batchTimeoutMs, 60_000)
      : fastCatalogRun
      ? Math.min(this.options.batchTimeoutMs, 20_000)
      : this.options.batchTimeoutMs;

    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        return await withTimeout(
          this.wbToOzonExecutor.executeProducts(batch, {
            pushToTarget: job.input.pushToTarget,
            includeRaw: job.input.includeRaw,
            awaitImportInfo: job.input.all ? false : true
          }),
          batchTimeoutMs,
          `Batch execution timed out after ${batchTimeoutMs} ms`
        );
      } catch (error) {
        lastError = error;
        const retryDelay = getRetryDelay(error) ?? this.options.retryDelayMs;
        if (attempt >= maxAttempts || !shouldRetry(error)) {
          throw error;
        }

        await delay(retryDelay);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async executeBatchResilient(
    job: TransferJobRecord,
    batch: NormalizedProduct[]
  ): Promise<BatchExecutionAggregate> {
    try {
      const result = await this.executeBatchWithRetry(job, batch);
      return {
        results: [result],
        failedExternalIds: [],
        errors: []
      };
    } catch (error) {
      if (batch.length <= 1) {
        const failedProduct = batch[0];
        if (failedProduct && this.shouldUseHeavyProductFallback(error)) {
          try {
            const fallbackResult = await this.executeHeavyProductFallback(job, failedProduct);
            return {
              results: [fallbackResult],
              failedExternalIds: [],
              errors: []
            };
          } catch (fallbackError) {
            return {
              results: [],
              failedExternalIds: [failedProduct.externalId],
              errors: [
                `${failedProduct.externalId}: ${
                  fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
                }`
              ]
            };
          }
        }

        return {
          results: [],
          failedExternalIds: failedProduct ? [failedProduct.externalId] : [],
          errors: [
            `${failedProduct?.externalId ?? "unknown"}: ${error instanceof Error ? error.message : String(error)}`
          ]
        };
      }

      const midpoint = Math.ceil(batch.length / 2);
      const left = await this.executeBatchResilient(job, batch.slice(0, midpoint));
      const right = await this.executeBatchResilient(job, batch.slice(midpoint));

      return {
        results: [...left.results, ...right.results],
        failedExternalIds: [...left.failedExternalIds, ...right.failedExternalIds],
        errors: [...left.errors, ...right.errors]
      };
    }
  }

  private async executeHeavyProductFallback(
    job: TransferJobRecord,
    product: NormalizedProduct
  ): Promise<WbToOzonExecutionResult> {
    const heavyTimeoutMs =
      this.isSlowLaneRetryRun(job)
        ? 0
        : this.options.batchTimeoutMs < 1_000
          ? Math.max(this.options.batchTimeoutMs * 10, 250)
          : Math.max(this.options.batchTimeoutMs * 6, 120_000);

    return withTimeout(
      this.wbToOzonExecutor.executeProducts([product], {
        pushToTarget: job.input.pushToTarget,
        includeRaw: job.input.includeRaw,
        awaitImportInfo: false,
        lightweightMode: true,
        maxCandidateAttempts: 1
      }),
      heavyTimeoutMs,
      `Heavy product fallback timed out after ${heavyTimeoutMs} ms`
    );
  }

  private async loadJobProducts(
    job: TransferJobRecord,
    state: {
      completed: Set<string>;
      failed: Set<string>;
      skipped: Set<string>;
      alreadyTransferred: Set<string>;
    }
  ): Promise<NormalizedProduct[]> {
    if (job.input.externalIds?.length) {
      const externalIds = [...job.input.externalIds];
      const storedProducts = await this.store.findProductSnapshots(externalIds);
      const storedMap = new Map(storedProducts.map((product) => [product.externalId, product]));
      const missingExternalIds = externalIds.filter((externalId) => !storedMap.has(externalId));

      if (missingExternalIds.length === 0) {
        return externalIds
          .map((externalId) => storedMap.get(externalId))
          .filter((item): item is NormalizedProduct => Boolean(item));
      }

      const lookupChunkSize = this.isSlowLaneRetryRun(job) ? 10 : 25;
      for (const chunkIds of chunk(missingExternalIds, lookupChunkSize)) {
        const loadedChunk = await this.wbToOzonExecutor.loadProducts({
          externalIds: chunkIds,
          includeRaw: job.input.includeRaw
        });
        this.markRememberedAsSkipped(loadedChunk, state);

        for (const product of loadedChunk) {
          storedMap.set(product.externalId, product);
        }
      }

      return externalIds
        .map((externalId) => storedMap.get(externalId))
        .filter((item): item is NormalizedProduct => Boolean(item));
    }

    if (!job.input.pushToTarget || job.input.forceRetry || job.input.externalIds?.length) {
      const loaded = await this.wbToOzonExecutor.loadProducts({
        limit: job.input.limit,
        all: job.input.all,
        externalIds: job.input.externalIds,
        wbCategoryId: job.input.wbCategoryId,
        wbCategoryName: job.input.wbCategoryName,
        dateFrom: job.input.dateFrom,
        dateTo: job.input.dateTo,
        dateField: job.input.dateField,
        includeRaw: job.input.includeRaw
      });
      this.markRememberedAsSkipped(loaded, state);
      return loaded;
    }

    if (job.input.all) {
      const loaded = await this.wbToOzonExecutor.loadProducts({
        all: true,
        wbCategoryId: job.input.wbCategoryId,
        wbCategoryName: job.input.wbCategoryName,
        dateFrom: job.input.dateFrom,
        dateTo: job.input.dateTo,
        dateField: job.input.dateField,
        includeRaw: job.input.includeRaw
      });

      const available = this.filterActiveProducts(loaded, state);
      const fresh = await this.excludeExistingInTarget(available, state.skipped);
      return fresh;
    }

    const targetCount = Math.max(1, job.input.limit ?? this.getJobBatchSize(job));
    const scanLimit = Math.max(targetCount * 10, 200);
    const loaded = await this.wbToOzonExecutor.loadProducts({
      limit: scanLimit,
      wbCategoryId: job.input.wbCategoryId,
      wbCategoryName: job.input.wbCategoryName,
      dateFrom: job.input.dateFrom,
      dateTo: job.input.dateTo,
      dateField: job.input.dateField,
      includeRaw: job.input.includeRaw
    });

    this.markRememberedAsSkipped(loaded, state);
    const available = this.filterActiveProducts(loaded, state);
    const fresh = await this.excludeExistingInTarget(available, state.skipped);

    return fresh.slice(0, targetCount);
  }

  private filterActiveProducts(
    products: NormalizedProduct[],
    state: {
      completed: Set<string>;
      failed: Set<string>;
      skipped: Set<string>;
      alreadyTransferred: Set<string>;
    }
  ): NormalizedProduct[] {
    return products.filter(
      (product) =>
        !state.completed.has(product.externalId) &&
        !state.failed.has(product.externalId) &&
        !state.skipped.has(product.externalId) &&
        !state.alreadyTransferred.has(product.externalId)
    );
  }

  private markRememberedAsSkipped(
    products: NormalizedProduct[],
    state: {
      completed: Set<string>;
      alreadyTransferred: Set<string>;
      skipped: Set<string>;
    }
  ): void {
    for (const product of products) {
      if (state.alreadyTransferred.has(product.externalId) && !state.completed.has(product.externalId)) {
        state.skipped.add(product.externalId);
      }
    }
  }

  private async excludeExistingInTarget(
    products: NormalizedProduct[],
    skipped: Set<string>
  ): Promise<NormalizedProduct[]> {
    const { newProducts, existingExternalIds } =
      await this.wbToOzonExecutor.filterExistingInTarget(products);
    for (const externalId of existingExternalIds) {
      skipped.add(externalId);
    }

    return newProducts;
  }

  private isFastCatalogRun(job: TransferJobRecord): boolean {
    return Boolean(job.input.all && job.input.pushToTarget && !job.input.forceRetry);
  }

  private isSlowLaneRetryRun(job: TransferJobRecord): boolean {
    return Boolean(job.input.forceRetry && job.input.externalIds?.length);
  }

  private getJobBatchSize(job: TransferJobRecord): number {
    if (job.input.batchSize) {
      return Math.max(1, job.input.batchSize);
    }

    if (this.isFastCatalogRun(job)) {
      return 2;
    }

    return Math.max(1, this.options.defaultBatchSize);
  }

  private getJobPageSize(job: TransferJobRecord): number {
    if (job.input.dateFrom || job.input.dateTo) {
      return 20;
    }

    if (this.isSlowLaneRetryRun(job)) {
      return 10;
    }

    return 100;
  }

  private shouldUseHeavyProductFallback(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.toLowerCase().includes("timed out");
  }
}

function shouldRetry(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.status === 429 || error.status >= 500;
  }

  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("429") ||
    message.includes("UND_ERR_CONNECT_TIMEOUT") ||
    message.toLowerCase().includes("timed out")
  );
}

function getRetryDelay(error: unknown): number | undefined {
  if (error instanceof HttpError) {
    return error.retryAfterMs;
  }

  return undefined;
}

function buildCombinedReviewMessage(reviewItems: unknown[] | undefined): string | undefined {
  if (!reviewItems || reviewItems.length === 0) {
    return undefined;
  }

  const lines = ["Ozon category review is required:"];
  for (const [index, item] of reviewItems.entries()) {
    const typed = item as {
      title?: string;
      externalId?: string;
      wbCategoryName?: string;
      recommendedCategory?: { name?: string; confidence?: number };
      alternatives?: Array<{ name?: string; confidence?: number }>;
      reasons?: string[];
    };
    const recommendation = typed.recommendedCategory?.name
      ? `${typed.recommendedCategory.name} (${(typed.recommendedCategory.confidence ?? 0).toFixed(2)})`
      : "no confident candidate";
    const alternatives = (typed.alternatives ?? [])
      .slice(1)
      .map((alternative) => `${alternative.name ?? "unknown"} (${(alternative.confidence ?? 0).toFixed(2)})`)
      .join(", ");
    lines.push(
      `${index + 1}. ${typed.title ?? "Unknown"} [${typed.externalId ?? "unknown"}]`,
      `WB category: ${typed.wbCategoryName ?? "not specified"}`,
      `Recommended category: ${recommendation}`,
      alternatives ? `Alternatives: ${alternatives}` : "Alternatives: none",
      `Reason: ${(typed.reasons ?? []).join("; ")}`
    );
  }
  return lines.join("\n");
}

function chunk<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }

  return result;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sumNumbers(values: number[], current: number): number {
  return values.reduce((sum, value) => sum + value, current);
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  if (timeoutMs <= 0) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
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

function toStoredProductSnapshot(product: NormalizedProduct): NormalizedProduct {
  return {
    ...product,
    images: [...product.images],
    attributes: [...product.attributes],
    raw: undefined
  };
}

function shouldStopDatePagedScan(
  job: TransferJobRecord,
  nextCursor?: WildberriesCardsCursor
): boolean {
  if (!job.input.dateFrom || !nextCursor?.updatedAt) {
    return false;
  }

  const nextUpdatedAt = Date.parse(nextCursor.updatedAt);
  const dateFrom = Date.parse(job.input.dateFrom);

  return Number.isFinite(nextUpdatedAt) && Number.isFinite(dateFrom) && nextUpdatedAt < dateFrom;
}
