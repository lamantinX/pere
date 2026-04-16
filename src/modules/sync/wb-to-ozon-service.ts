import type { SyncOptions, SyncResult } from "../marketplaces/contracts.js";
import type { OzonProductPayload } from "../marketplaces/ozon/types.js";
import { OzonAdapter } from "../marketplaces/ozon/ozon-client.js";
import { WildberriesAdapter } from "../marketplaces/wildberries/wb-client.js";
import { AttributeOverrideStore } from "../mapping/attribute-override-store.js";
import { WbToOzonAutoMapper } from "../mapping/auto-mapper.js";
import { WbToOzonExecutor } from "./wb-to-ozon-executor.js";

export class WildberriesToOzonService {
  private readonly executor: WbToOzonExecutor;

  constructor(
    sourceAdapter: WildberriesAdapter,
    targetAdapter: OzonAdapter,
    autoMapper: WbToOzonAutoMapper,
    attributeOverrideStore: AttributeOverrideStore,
    options?: {
      universalBrandFallback?: string;
    }
  ) {
    this.executor = new WbToOzonExecutor(
      sourceAdapter,
      targetAdapter,
      autoMapper,
      attributeOverrideStore,
      options
    );
  }

  async run(options: SyncOptions = {}): Promise<SyncResult<OzonProductPayload>> {
    const result = await this.executor.execute(options);
    return result.syncResult;
  }
}
