import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { NormalizedProduct } from "../../domain/product.js";

export interface TransferJobProgress {
  totalCount: number;
  processedCount: number;
  pushedCount: number;
  failedCount: number;
  reviewCount: number;
  skippedCount: number;
  batchCount: number;
  completedBatchCount: number;
  currentBatch?: number;
}

export interface TransferMemoryEntry {
  direction: "wb-to-ozon";
  externalId: string;
  offerId?: string;
  productId?: number;
  transferredAt: string;
  jobId: string;
}

export interface TransferJobRecord {
  id: string;
  direction: "wb-to-ozon";
  status: "queued" | "running" | "completed" | "needs_review" | "failed";
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  input: {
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
  progress: TransferJobProgress;
  reviewMessage?: string;
  reviewItems?: unknown[];
  warnings?: string[];
  importTaskIds?: string[];
  completedExternalIds: string[];
  failedExternalIds: string[];
  skippedExternalIds: string[];
  productSnapshots?: Record<string, NormalizedProduct>;
  error?: string;
}

interface TransferJobStoreShape {
  jobs: TransferJobRecord[];
  memory: TransferMemoryEntry[];
}

export class TransferJobStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async listJobs(): Promise<TransferJobRecord[]> {
    const file = await this.read();
    return file.jobs;
  }

  async getJob(id: string): Promise<TransferJobRecord | undefined> {
    const file = await this.read();
    return file.jobs.find((job) => job.id === id);
  }

  async upsertJob(job: TransferJobRecord): Promise<void> {
    const file = await this.read();
    const nextJobs = file.jobs.filter((item) => item.id !== job.id);
    nextJobs.push(job);
    await this.write({
      jobs: nextJobs,
      memory: file.memory
    });
  }

  async rememberTransfer(entry: TransferMemoryEntry): Promise<void> {
    const file = await this.read();
    const nextMemory = file.memory.filter(
      (item) => !(item.direction === entry.direction && item.externalId === entry.externalId)
    );
    nextMemory.push(entry);
    await this.write({
      jobs: file.jobs,
      memory: nextMemory
    });
  }

  async getMemory(direction: "wb-to-ozon", externalId: string): Promise<TransferMemoryEntry | undefined> {
    const file = await this.read();
    return file.memory.find(
      (item) => item.direction === direction && item.externalId === externalId
    );
  }

  async listMemory(direction: "wb-to-ozon"): Promise<TransferMemoryEntry[]> {
    const file = await this.read();
    return file.memory.filter((item) => item.direction === direction);
  }

  async clearMemory(direction?: "wb-to-ozon"): Promise<number> {
    const file = await this.read();
    const nextMemory =
      direction === undefined
        ? []
        : file.memory.filter((item) => item.direction !== direction);
    const removedCount = file.memory.length - nextMemory.length;

    await this.write({
      jobs: file.jobs,
      memory: nextMemory
    });

    return removedCount;
  }

  async findProductSnapshots(externalIds: string[]): Promise<NormalizedProduct[]> {
    if (externalIds.length === 0) {
      return [];
    }

    const file = await this.read();
    const wanted = new Set(externalIds);
    const found = new Map<string, NormalizedProduct>();
    const jobs = [...file.jobs].sort((left, right) => {
      const leftTs = Date.parse(left.completedAt ?? left.startedAt ?? left.createdAt);
      const rightTs = Date.parse(right.completedAt ?? right.startedAt ?? right.createdAt);
      return rightTs - leftTs;
    });

    for (const job of jobs) {
      for (const externalId of externalIds) {
        if (found.has(externalId)) {
          continue;
        }

        const snapshot = job.productSnapshots?.[externalId];
        if (snapshot && wanted.has(externalId)) {
          found.set(externalId, snapshot);
        }
      }

      if (found.size === externalIds.length) {
        break;
      }
    }

    return externalIds
      .map((externalId) => found.get(externalId))
      .filter((item): item is NormalizedProduct => Boolean(item));
  }

  private async read(): Promise<TransferJobStoreShape> {
    try {
      const content = await readFile(this.filePath, "utf8");
      if (!content.trim()) {
        return this.recoverFromBackups({
          jobs: [],
          memory: []
        });
      }
      const parsed = JSON.parse(content) as Partial<TransferJobStoreShape>;
      return this.recoverFromBackups({
        jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
        memory: Array.isArray(parsed.memory) ? parsed.memory : []
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || error instanceof SyntaxError) {
        return this.recoverFromBackups({
          jobs: [],
          memory: []
        });
      }

      throw error;
    }
  }

  private async recoverFromBackups(current: TransferJobStoreShape): Promise<TransferJobStoreShape> {
    if (current.memory.length > 0) {
      return current;
    }

    const backup = await this.readBestBackup();
    if (!backup || backup.memory.length === 0) {
      return current;
    }

    const mergedJobs = [...current.jobs];
    const existingJobIds = new Set(current.jobs.map((job) => job.id));
    for (const job of backup.jobs) {
      if (!existingJobIds.has(job.id)) {
        mergedJobs.push(job);
      }
    }

    return {
      jobs: mergedJobs,
      memory: backup.memory
    };
  }

  private async readBestBackup(): Promise<TransferJobStoreShape | undefined> {
    const dir = dirname(this.filePath);
    const file = basename(this.filePath);

    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return undefined;
    }

    const candidates = names
      .filter((name) => name.startsWith(`${file}.`) && name.endsWith(".tmp"))
      .sort()
      .reverse();

    let best: TransferJobStoreShape | undefined;
    let bestScore = -1;

    for (const name of candidates) {
      try {
        const content = await readFile(`${dir}/${name}`, "utf8");
        if (!content.trim()) {
          continue;
        }

        const parsed = JSON.parse(content) as Partial<TransferJobStoreShape>;
        const candidate: TransferJobStoreShape = {
          jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
          memory: Array.isArray(parsed.memory) ? parsed.memory : []
        };
        const score = candidate.memory.length * 10_000 + candidate.jobs.length;

        if (score > bestScore) {
          best = candidate;
          bestScore = score;
        }
      } catch {
        continue;
      }
    }

    return best;
  }

  private async write(data: TransferJobStoreShape): Promise<void> {
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
      const content = JSON.stringify(data, null, 2);

      await writeFile(tempPath, content, "utf8");

      try {
        await rename(tempPath, this.filePath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EACCES") {
          throw error;
        }

        await writeFile(this.filePath, content, "utf8");
      }
    });

    return this.writeChain;
  }
}
