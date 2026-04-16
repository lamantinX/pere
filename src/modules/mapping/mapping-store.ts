import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConfirmedCategoryMapping } from "./types.js";

interface MappingFileShape {
  mappings: ConfirmedCategoryMapping[];
}

export class MappingStore {
  constructor(private readonly filePath: string) {}

  async getByWbCategoryId(wbCategoryId?: string): Promise<ConfirmedCategoryMapping | undefined> {
    if (!wbCategoryId) {
      return undefined;
    }

    const file = await this.read();
    return file.mappings.find((mapping) => mapping.wbCategoryId === wbCategoryId);
  }

  async remember(mapping: ConfirmedCategoryMapping): Promise<void> {
    const file = await this.read();
    const nextMappings = file.mappings.filter(
      (item) => item.wbCategoryId !== mapping.wbCategoryId
    );

    nextMappings.push(mapping);
    await this.write({ mappings: nextMappings });
  }

  private async read(): Promise<MappingFileShape> {
    try {
      const content = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(content) as Partial<MappingFileShape>;
      return {
        mappings: Array.isArray(parsed.mappings) ? parsed.mappings : []
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { mappings: [] };
      }

      throw error;
    }
  }

  private async write(data: MappingFileShape): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(data, null, 2), "utf8");
  }
}

