import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface ManualAttributeOverride {
  externalId: string;
  attributeName: string;
  values: string[];
  updatedAt: string;
}

interface AttributeOverrideFileShape {
  overrides: ManualAttributeOverride[];
}

export class AttributeOverrideStore {
  constructor(private readonly filePath: string) {}

  async listForExternalId(externalId: string): Promise<ManualAttributeOverride[]> {
    const file = await this.read();
    return file.overrides.filter((item) => item.externalId === externalId);
  }

  async upsert(override: ManualAttributeOverride): Promise<void> {
    const file = await this.read();
    const next = file.overrides.filter(
      (item) =>
        !(
          item.externalId === override.externalId &&
          item.attributeName.toLowerCase() === override.attributeName.toLowerCase()
        )
    );

    next.push(override);
    await this.write({ overrides: next });
  }

  private async read(): Promise<AttributeOverrideFileShape> {
    try {
      const content = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(content) as Partial<AttributeOverrideFileShape>;
      return {
        overrides: Array.isArray(parsed.overrides) ? parsed.overrides : []
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { overrides: [] };
      }

      throw error;
    }
  }

  private async write(data: AttributeOverrideFileShape): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(data, null, 2), "utf8");
  }
}
