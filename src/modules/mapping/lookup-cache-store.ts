import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

interface LookupCacheEntry<TValue> {
  expiresAt: number;
  value: TValue;
}

interface LookupCacheFileShape {
  entries: Record<string, LookupCacheEntry<unknown>>;
}

export class LookupCacheStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async get<TValue>(key: string): Promise<TValue | undefined> {
    const file = await this.read();
    const entry = file.entries[key];

    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt <= Date.now()) {
      delete file.entries[key];
      await this.write(file).catch(() => undefined);
      return undefined;
    }

    return entry.value as TValue;
  }

  async set<TValue>(key: string, value: TValue, ttlMs: number): Promise<void> {
    const file = await this.read();
    file.entries[key] = {
      expiresAt: Date.now() + ttlMs,
      value
    };
    await this.write(file).catch(() => undefined);
  }

  async findDictionaryValueByText(
    candidates: string[]
  ): Promise<{ id: number; value: string } | undefined> {
    const normalizedCandidates = candidates
      .filter((item) => item && item.trim().length > 0)
      .map((item) => item.trim().toLowerCase());

    if (normalizedCandidates.length === 0) {
      return undefined;
    }

    const file = await this.read();

    for (const entry of Object.values(file.entries)) {
      if (entry.expiresAt <= Date.now() || !Array.isArray(entry.value)) {
        continue;
      }

      for (const item of entry.value) {
        if (
          !item ||
          typeof item !== "object" ||
          typeof (item as { id?: unknown }).id !== "number" ||
          typeof (item as { value?: unknown }).value !== "string"
        ) {
          continue;
        }

        const normalizedValue = (item as { value: string }).value.trim().toLowerCase();
        if (normalizedCandidates.includes(normalizedValue)) {
          return {
            id: (item as { id: number }).id,
            value: (item as { value: string }).value
          };
        }
      }
    }

    return undefined;
  }

  private async read(): Promise<LookupCacheFileShape> {
    try {
      const content = await readFile(this.filePath, "utf8");
      if (!content.trim()) {
        return { entries: {} };
      }
      const parsed = JSON.parse(content) as Partial<LookupCacheFileShape>;
      return {
        entries:
          parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {}
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || error instanceof SyntaxError) {
        return { entries: {} };
      }

      throw error;
    }
  }

  private async write(data: LookupCacheFileShape): Promise<void> {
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
