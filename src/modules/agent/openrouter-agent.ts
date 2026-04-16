import { AttributeOverrideStore } from "../mapping/attribute-override-store.js";
import { WbToOzonAutoMapper } from "../mapping/auto-mapper.js";
import { TransferJobService } from "../jobs/transfer-job-service.js";
import type { TransferJobRecord } from "../jobs/transfer-job-store.js";
import { WbToOzonExecutor } from "../sync/wb-to-ozon-executor.js";

interface OpenRouterAgentOptions {
  apiBaseUrl: string;
  apiKey?: string;
  model: string;
  appUrl?: string;
  appName?: string;
}

type ToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

type ChatMessage =
  | { role: "system" | "user" | "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string; name?: string };

type ToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export class OpenRouterMarketplaceAgent {
  private static readonly MAX_AUTO_CONTINUE_ROUNDS = 12;

  constructor(
    private readonly options: OpenRouterAgentOptions,
    private readonly jobService: TransferJobService,
    private readonly autoMapper: WbToOzonAutoMapper,
    private readonly attributeOverrideStore: AttributeOverrideStore,
    private readonly executor: WbToOzonExecutor
  ) {}

  async run(input: { message: string; maxSteps?: number }): Promise<{
    message: string;
    toolTrace: Array<{ tool: string; args: unknown; result: unknown }>;
    model: string;
  }> {
    if (!this.options.apiKey) {
      throw new Error("OPENROUTER_API_KEY is required");
    }

    const directJobId = extractJobIdFromText(input.message);
    if (directJobId) {
      const directResult = await this.runDirectJobAutomation(directJobId);
      if (directResult) {
        return {
          ...directResult,
          model: this.options.model
        };
      }
    }

    const messages: ChatMessage[] = [
      {
        role: "system",
        content:
          "You are a marketplace transfer agent for WB to Ozon. Use tools instead of making assumptions. If a transfer job needs category review, explain the recommended category and the alternatives in plain text. Keep answers concise and operational."
      },
      {
        role: "user",
        content: input.message
      }
    ];
    const toolTrace: Array<{ tool: string; args: unknown; result: unknown }> = [];
    const maxSteps = input.maxSteps ?? 6;
    let latestTerminalJob: Record<string, unknown> | undefined;
    let latestObservedJob: Record<string, unknown> | undefined;

    for (let step = 0; step < maxSteps; step += 1) {
      const response = await fetch(`${this.options.apiBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          "Content-Type": "application/json",
          ...(this.options.appUrl ? { "HTTP-Referer": this.options.appUrl } : {}),
          ...(this.options.appName ? { "X-OpenRouter-Title": this.options.appName } : {})
        },
        body: JSON.stringify({
          model: this.options.model,
          temperature: 0.1,
          tool_choice: "required",
          messages,
          tools: getMarketplaceTools()
        })
      });

      if (!response.ok) {
        throw new Error(`OpenRouter request failed: ${response.status} ${await response.text()}`);
      }

      const payload = (await response.json()) as {
        choices?: Array<{
          message?: {
            role?: "assistant";
            content?: string | null;
            tool_calls?: ToolCall[];
          };
        }>;
      };
      const choice = payload.choices?.[0]?.message;
      if (!choice) {
        throw new Error("OpenRouter returned no assistant message");
      }

      const assistantMessage: ChatMessage = {
        role: "assistant",
        content: choice.content ?? "",
        ...(choice.tool_calls ? { tool_calls: choice.tool_calls } : {})
      };
      messages.push(assistantMessage);

      if (!choice.tool_calls || choice.tool_calls.length === 0) {
        if (!(choice.content ?? "").trim()) {
          const fallbackJobId = extractJobIdFromText(input.message);
          if (fallbackJobId) {
            const fallbackJob = await this.jobService.getJob(fallbackJobId);
            if (fallbackJob) {
              const autoContinuedJob = await this.tryAutoContinueJob(
                fallbackJob as unknown as Record<string, unknown>,
                toolTrace
              );
              if (autoContinuedJob) {
                return {
                  message: summarizeTerminalJob(
                    autoContinuedJob as unknown as Record<string, unknown>
                  ),
                  toolTrace,
                  model: this.options.model
                };
              }
            }
          }
        }

        return {
          message: choice.content ?? "",
          toolTrace,
          model: this.options.model
        };
      }

      for (const toolCall of choice.tool_calls) {
        const args = safeParseJson(toolCall.function.arguments);
        const result = await this.executeTool(toolCall.function.name, args);
        const observedJob = extractObservedJob(toolCall.function.name, result);
        if (observedJob) {
          latestObservedJob = observedJob;
        }
        const terminalJob = extractTerminalJob(toolCall.function.name, result);
        if (terminalJob) {
          latestTerminalJob = terminalJob;
        }
        toolTrace.push({
          tool: toolCall.function.name,
          args,
          result
        });
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          name: toolCall.function.name,
          content: JSON.stringify(result)
        });
      }

      if (latestTerminalJob) {
        const autoContinuedJob = await this.tryAutoContinueJob(latestTerminalJob, toolTrace);
        if (autoContinuedJob) {
          latestObservedJob = autoContinuedJob as unknown as Record<string, unknown>;
          const continuedTerminalJob =
            extractTerminalJob("get_job_status", autoContinuedJob) ?? latestTerminalJob;
          if (
            String((autoContinuedJob as unknown as Record<string, unknown>).id ?? "") !==
              String(latestTerminalJob.id ?? "") &&
            step < maxSteps - 1
          ) {
            latestTerminalJob = continuedTerminalJob;
            continue;
          }
          latestTerminalJob = continuedTerminalJob;
        }

        return {
          message: summarizeTerminalJob(latestTerminalJob),
          toolTrace,
          model: this.options.model
        };
      }
    }

    if (latestTerminalJob) {
      return {
        message: summarizeTerminalJob(latestTerminalJob),
        toolTrace,
        model: this.options.model
      };
    }

    if (latestObservedJob) {
      return {
        message: summarizeObservedJob(latestObservedJob),
        toolTrace,
        model: this.options.model
      };
    }

    throw new Error("OpenRouter agent exceeded maxSteps without a final answer");
  }

  private async executeTool(name: string, args: unknown): Promise<unknown> {
    switch (name) {
      case "create_wb_to_ozon_job": {
        const input = ensureObject(args);
        return this.jobService.createWbToOzonJob({
          limit: asOptionalNumber(input.limit),
          pushToTarget: asOptionalBoolean(input.pushToTarget) ?? false,
          includeRaw: asOptionalBoolean(input.includeRaw) ?? false,
          all: asOptionalBoolean(input.all),
          externalIds: asOptionalStringArray(input.externalIds),
          wbCategoryId: asOptionalString(input.wbCategoryId),
          wbCategoryName: asOptionalString(input.wbCategoryName),
          dateFrom: asOptionalString(input.dateFrom),
          dateTo: asOptionalString(input.dateTo),
          dateField: asOptionalDateField(input.dateField),
          batchSize: asOptionalNumber(input.batchSize),
          forceRetry: asOptionalBoolean(input.forceRetry)
        });
      }
      case "get_job_status": {
        const input = ensureObject(args);
        return this.jobService.getJob(asString(input.jobId));
      }
      case "resume_job": {
        const input = ensureObject(args);
        return this.jobService.resumeJob(asString(input.jobId));
      }
      case "clear_transfer_memory": {
        const input = ensureObject(args);
        return this.jobService.clearTransferMemory(asOptionalDirection(input.direction));
      }
      case "confirm_wb_to_ozon_category": {
        const input = ensureObject(args);
        await this.autoMapper.rememberConfirmedMapping({
          wbCategoryId: asString(input.wbCategoryId),
          wbCategoryName: asOptionalString(input.wbCategoryName),
          ozonCategoryId: asNumber(input.ozonCategoryId),
          ozonCategoryName: asString(input.ozonCategoryName),
          ozonDescriptionCategoryId: asOptionalNumber(input.ozonDescriptionCategoryId),
          confidence: asOptionalNumber(input.confidence),
          source: "manual-confirmed"
        });
        return { status: "stored" };
      }
      case "save_wb_to_ozon_attribute_override": {
        const input = ensureObject(args);
        const values = Array.isArray(input.values)
          ? input.values.map((item) => String(item))
          : [];
        await this.attributeOverrideStore.upsert({
          externalId: asString(input.externalId),
          attributeName: asString(input.attributeName),
          values,
          updatedAt: new Date().toISOString()
        });
        return { status: "stored" };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private async tryAutoContinueJob(
    terminalJob: Record<string, unknown>,
    toolTrace: Array<{ tool: string; args: unknown; result: unknown }>
  ): Promise<TransferJobRecord | undefined> {
    return this.autoContinueJobLoop(
      terminalJob as unknown as TransferJobRecord,
      toolTrace,
      0,
      new Set<string>()
    );
  }

  private async autoContinueJobLoop(
    terminalJob: TransferJobRecord,
    toolTrace: Array<{ tool: string; args: unknown; result: unknown }>,
    round: number,
    seenJobIds: Set<string>
  ): Promise<TransferJobRecord | undefined> {
    if (round >= OpenRouterMarketplaceAgent.MAX_AUTO_CONTINUE_ROUNDS) {
      return terminalJob;
    }

    if (seenJobIds.has(terminalJob.id)) {
      return terminalJob;
    }

    seenJobIds.add(terminalJob.id);
    const status = String(terminalJob.status ?? "");
    const followUp = await this.buildAutoFollowUpJob(terminalJob, toolTrace);
    if (!followUp) {
      return status === "needs_review" || status === "failed" || status === "completed"
        ? terminalJob
        : undefined;
    }

    const nextTerminalJob = await this.waitForJobTerminalState(followUp.id);
    if (!nextTerminalJob) {
      return followUp;
    }

    return this.autoContinueJobLoop(nextTerminalJob, toolTrace, round + 1, seenJobIds);
  }

  private async buildAutoFollowUpJob(
    terminalJob: TransferJobRecord,
    toolTrace: Array<{ tool: string; args: unknown; result: unknown }>
  ): Promise<TransferJobRecord | undefined> {
    const retryExternalIds = new Set<string>();

    if (String(terminalJob.status ?? "") === "needs_review") {
      const reviewItems = await this.hydrateReviewItems(asReviewItems(terminalJob.reviewItems));
      const actionable: Array<{
        item: AgentReviewItem;
        selectedCategory: NonNullable<AgentReviewItem["recommendedCategory"]>;
      }> = [];

      for (const item of reviewItems) {
        const selectedCategory = await this.pickAutoReviewCategory(item);
        if (!selectedCategory) {
          continue;
        }

        actionable.push({ item, selectedCategory });
      }

      const seenWbCategories = new Set<string>();
      for (const { item, selectedCategory } of actionable) {
        if (!item.wbCategoryId) {
          continue;
        }

        retryExternalIds.add(item.externalId);

        if (seenWbCategories.has(item.wbCategoryId)) {
          continue;
        }

        seenWbCategories.add(item.wbCategoryId);
        const args = {
          wbCategoryId: item.wbCategoryId,
          wbCategoryName: item.wbCategoryName,
          ozonCategoryId: selectedCategory.id,
          ozonCategoryName: selectedCategory.name,
          ozonDescriptionCategoryId: selectedCategory.descriptionCategoryId,
          confidence: selectedCategory.confidence
        };
        await this.autoMapper.rememberConfirmedMapping({
          wbCategoryId: item.wbCategoryId,
          wbCategoryName: item.wbCategoryName,
          ozonCategoryId: selectedCategory.id,
          ozonCategoryName: selectedCategory.name,
          ozonDescriptionCategoryId: selectedCategory.descriptionCategoryId,
          confidence: selectedCategory.confidence,
          source: "manual-confirmed"
        });
        toolTrace.push({
          tool: "confirm_wb_to_ozon_category",
          args,
          result: { status: "stored", source: "agent-auto-review" }
        });
      }

      for (const item of reviewItems) {
        const autoOverrides = this.buildAutoAttributeOverrides(item);
        if (autoOverrides.length === 0) {
          continue;
        }

        retryExternalIds.add(item.externalId);
        for (const override of autoOverrides) {
          await this.attributeOverrideStore.upsert({
            externalId: item.externalId,
            attributeName: override.attributeName,
            values: override.values,
            updatedAt: new Date().toISOString()
          });
          toolTrace.push({
            tool: "save_wb_to_ozon_attribute_override",
            args: {
              externalId: item.externalId,
              attributeName: override.attributeName,
              values: override.values
            },
            result: { status: "stored", source: "agent-auto-override" }
          });
        }
      }
    }

    for (const externalId of terminalJob.failedExternalIds ?? []) {
      retryExternalIds.add(externalId);
    }

    const retryList = [...retryExternalIds];
    if (retryList.length === 0) {
      return undefined;
    }

    const retryJob = await this.jobService.createWbToOzonJob({
      externalIds: retryList,
      pushToTarget: true,
      includeRaw: false,
      forceRetry: true,
      batchSize: 5
    });
    toolTrace.push({
      tool: "create_wb_to_ozon_job",
      args: {
        externalIds: retryList,
        pushToTarget: true,
        includeRaw: false,
        forceRetry: true,
        batchSize: 5
      },
      result: retryJob
    });

    return retryJob;
  }

  private async waitForJobTerminalState(jobId: string): Promise<TransferJobRecord | undefined> {
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const job = await this.jobService.getJob(jobId);
      if (!job) {
        return undefined;
      }

      if (isTerminalStatus(job.status)) {
        return job;
      }

      await delay(5_000);
    }

    return this.jobService.getJob(jobId);
  }

  private async runDirectJobAutomation(jobId: string): Promise<{
    message: string;
    toolTrace: Array<{ tool: string; args: unknown; result: unknown }>;
  } | undefined> {
    const job = await this.jobService.getJob(jobId);
    if (!job) {
      return undefined;
    }

    const toolTrace: Array<{ tool: string; args: unknown; result: unknown }> = [
      {
        tool: "get_job_status",
        args: { jobId },
        result: job
      }
    ];

    const autoContinuedJob = await this.tryAutoContinueJob(
      job as unknown as Record<string, unknown>,
      toolTrace
    );

    const terminalJob = autoContinuedJob ?? job;
    return {
      message: summarizeTerminalJob(terminalJob as unknown as Record<string, unknown>),
      toolTrace
    };
  }

  private async hydrateReviewItems(reviewItems: AgentReviewItem[]): Promise<AgentReviewItem[]> {
    const missingCategoryIds = reviewItems.filter((item) => !item.wbCategoryId).map((item) => item.externalId);
    if (missingCategoryIds.length === 0) {
      return reviewItems;
    }

    const products = await this.executor.loadProducts({
      externalIds: missingCategoryIds,
      includeRaw: false
    });
    const categoryIdByExternalId = new Map(
      products.map((product) => [product.externalId, product.category?.id])
    );

    return reviewItems.map((item) => ({
      ...item,
      wbCategoryId: item.wbCategoryId ?? categoryIdByExternalId.get(item.externalId)
    }));
  }

  private async pickAutoReviewCategory(
    item: AgentReviewItem
  ): Promise<NonNullable<AgentReviewItem["recommendedCategory"]> | undefined> {
    if (!item.wbCategoryId) {
      return undefined;
    }

    const stored = await this.autoMapper.getConfirmedMappingByWbCategoryId(item.wbCategoryId);
    if (stored) {
      return {
        id: stored.ozonCategoryId,
        name: stored.ozonCategoryName,
        descriptionCategoryId: stored.ozonDescriptionCategoryId,
        confidence: stored.confidence
      };
    }

    const candidates = dedupeReviewCandidates(item);
    if (candidates.length === 0) {
      return undefined;
    }

    const forced = pickForcedReviewCandidate(item, candidates);
    if (forced) {
      return forced;
    }

    const lexical = pickLexicalReviewCandidate(item, candidates);
    if (lexical) {
      return lexical;
    }

    const recommended = item.recommendedCategory;
    if (recommended && (recommended.confidence ?? 0) >= 0.6) {
      return recommended;
    }

    return undefined;
  }

  private buildAutoAttributeOverrides(
    item: AgentReviewItem
  ): Array<{ attributeName: string; values: string[] }> {
    const title = normalizeReviewText(item.title);
    const category = normalizeReviewText(item.wbCategoryName);
    const overrides: Array<{ attributeName: string; values: string[] }> = [];

    if (category.includes("полоски для депиляции") || title.includes("депиляц")) {
      overrides.push({
        attributeName: "Класс опасности товара",
        values: ["Не опасен"]
      });
    }

    if (category.includes("браслет")) {
      overrides.push({
        attributeName: "Пол",
        values: ["Унисекс"]
      });
    }

    return overrides;
  }
}

function getMarketplaceTools(): ToolDefinition[] {
  return [
    {
      type: "function",
      function: {
        name: "create_wb_to_ozon_job",
        description:
          "Start a WB to Ozon transfer job. Use pushToTarget=true for a real transfer and false for preview.",
        parameters: {
          type: "object",
          properties: {
            limit: { type: "number" },
            pushToTarget: { type: "boolean" },
            includeRaw: { type: "boolean" },
            all: { type: "boolean" },
            externalIds: { type: "array", items: { type: "string" } },
            wbCategoryId: { type: "string" },
            wbCategoryName: { type: "string" },
            dateFrom: { type: "string", description: "ISO datetime lower bound" },
            dateTo: { type: "string", description: "ISO datetime upper bound" },
            dateField: { type: "string", enum: ["createdAt", "updatedAt"] },
            batchSize: { type: "number" },
            forceRetry: { type: "boolean" }
          },
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "get_job_status",
        description: "Get transfer job status, review items, import result, and review message.",
        parameters: {
          type: "object",
          properties: {
            jobId: { type: "string" }
          },
          required: ["jobId"],
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "resume_job",
        description: "Resume a failed or interrupted transfer job from its saved checkpoint.",
        parameters: {
          type: "object",
          properties: {
            jobId: { type: "string" }
          },
          required: ["jobId"],
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "clear_transfer_memory",
        description: "Clear remembered transferred cards so the same WB cards can be transferred again.",
        parameters: {
          type: "object",
          properties: {
            direction: { type: "string", enum: ["wb-to-ozon"] }
          },
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "confirm_wb_to_ozon_category",
        description: "Store a confirmed WB to Ozon category mapping for future transfers.",
        parameters: {
          type: "object",
          properties: {
            wbCategoryId: { type: "string" },
            wbCategoryName: { type: "string" },
            ozonCategoryId: { type: "number" },
            ozonCategoryName: { type: "string" },
            ozonDescriptionCategoryId: { type: "number" },
            confidence: { type: "number" }
          },
          required: ["wbCategoryId", "ozonCategoryId", "ozonCategoryName"],
          additionalProperties: false
        }
      }
    },
    {
      type: "function",
      function: {
        name: "save_wb_to_ozon_attribute_override",
        description: "Store a manual attribute override for a specific WB card before transfer.",
        parameters: {
          type: "object",
          properties: {
            externalId: { type: "string" },
            attributeName: { type: "string" },
            values: {
              type: "array",
              items: { type: "string" }
            }
          },
          required: ["externalId", "attributeName", "values"],
          additionalProperties: false
        }
      }
    }
  ];
}

function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTerminalStatus(status: string): boolean {
  return status === "completed" || status === "needs_review" || status === "failed";
}

type AgentReviewItem = {
  externalId: string;
  wbCategoryId?: string;
  wbCategoryName?: string;
  title?: string;
  recommendedCategory?: {
    id: number;
    name: string;
    confidence?: number;
    descriptionCategoryId?: number;
  };
};

function asReviewItems(value: unknown): AgentReviewItem[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item) => item && typeof item === "object")
    .map((item) => item as AgentReviewItem)
    .filter((item) => typeof item.externalId === "string");
}

function extractJobIdFromText(value: string): string | undefined {
  const match = value.match(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i
  );
  return match?.[0];
}

function ensureObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Expected non-empty string");
  }

  return value;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("Expected number");
  }

  return value;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value.map((item) => String(item));
}

function asOptionalDateField(value: unknown): "createdAt" | "updatedAt" | undefined {
  return value === "createdAt" || value === "updatedAt" ? value : undefined;
}

function asOptionalDirection(value: unknown): "wb-to-ozon" | undefined {
  return value === "wb-to-ozon" ? value : undefined;
}

function extractTerminalJob(toolName: string, result: unknown): Record<string, unknown> | undefined {
  if ((toolName !== "create_wb_to_ozon_job" && toolName !== "get_job_status" && toolName !== "resume_job") || !result || typeof result !== "object" || Array.isArray(result)) {
    return undefined;
  }

  const job = result as Record<string, unknown>;
  const status = job.status;
  if (status === "completed" || status === "needs_review" || status === "failed") {
    return job;
  }

  return undefined;
}

function extractObservedJob(toolName: string, result: unknown): Record<string, unknown> | undefined {
  if (
    (toolName !== "create_wb_to_ozon_job" &&
      toolName !== "get_job_status" &&
      toolName !== "resume_job") ||
    !result ||
    typeof result !== "object" ||
    Array.isArray(result)
  ) {
    return undefined;
  }

  return result as Record<string, unknown>;
}

function summarizeTerminalJob(job: Record<string, unknown>): string {
  const status = typeof job.status === "string" ? job.status : "unknown";
  const progress =
    job.progress && typeof job.progress === "object" && !Array.isArray(job.progress)
      ? (job.progress as Record<string, unknown>)
      : {};
  const processedCount =
    typeof progress.processedCount === "number" ? progress.processedCount : undefined;
  const totalCount = typeof progress.totalCount === "number" ? progress.totalCount : undefined;
  const pushedCount = typeof progress.pushedCount === "number" ? progress.pushedCount : 0;
  const reviewMessage = typeof job.reviewMessage === "string" ? job.reviewMessage : undefined;
  const error = typeof job.error === "string" ? job.error : undefined;

  if (status === "needs_review") {
    return (
      buildClarificationQuestion(job) ??
      reviewMessage ??
      "Transfer requires category review."
    );
  }

  if (status === "failed") {
    const clarificationQuestion = buildClarificationQuestion(job);
    if (clarificationQuestion) {
      return clarificationQuestion;
    }

    return error
      ? `Transfer job failed: ${error}`
      : "Transfer job failed before completion.";
  }

  if (status === "completed") {
    const progressText =
      processedCount !== undefined && totalCount !== undefined
        ? `${processedCount} of ${totalCount}`
        : "all selected";
    return `Transfer job completed. Processed ${progressText} cards. Pushed ${pushedCount} cards to Ozon.`;
  }

  return `Transfer job status: ${status}.`;
}

function summarizeObservedJob(job: Record<string, unknown>): string {
  const status = typeof job.status === "string" ? job.status : "unknown";
  const progress =
    job.progress && typeof job.progress === "object" && !Array.isArray(job.progress)
      ? (job.progress as Record<string, unknown>)
      : {};
  const processedCount =
    typeof progress.processedCount === "number" ? progress.processedCount : undefined;
  const totalCount = typeof progress.totalCount === "number" ? progress.totalCount : undefined;
  const currentBatch =
    typeof progress.currentBatch === "number" ? progress.currentBatch : undefined;
  const completedBatchCount =
    typeof progress.completedBatchCount === "number"
      ? progress.completedBatchCount
      : undefined;
  const batchCount = typeof progress.batchCount === "number" ? progress.batchCount : undefined;

  const processedText =
    processedCount !== undefined && totalCount !== undefined
      ? `${processedCount} of ${totalCount}`
      : "current selection";
  const batchText =
    currentBatch !== undefined && batchCount !== undefined
      ? ` Batch ${currentBatch} of ${batchCount}.`
      : completedBatchCount !== undefined && batchCount !== undefined
        ? ` Completed batches ${completedBatchCount} of ${batchCount}.`
        : "";

  return `Transfer job is ${status}. Processed ${processedText}.${batchText}`;
}

function buildClarificationQuestion(job: Record<string, unknown>): string | undefined {
  const reviewItems = asReviewItems(job.reviewItems);
  const firstReviewItem = reviewItems[0];
  if (firstReviewItem) {
    const alternatives = [
      firstReviewItem.recommendedCategory,
      ...extractAlternativeCategories(firstReviewItem)
    ]
      .filter((item, index, array) => {
        if (!item) {
          return false;
        }

        return (
          array.findIndex(
            (candidate) =>
              candidate &&
              candidate.id === item.id &&
              candidate.descriptionCategoryId === item.descriptionCategoryId
          ) === index
        );
      })
      .filter(isDefined)
      .slice(0, 3)
      .map((item) => {
        const confidence =
          typeof item.confidence === "number" ? ` (${item.confidence.toFixed(2)})` : "";
        return `${item.name}${confidence}`;
      });

    const wbCategoryText = firstReviewItem.wbCategoryName
      ? `WB category: ${firstReviewItem.wbCategoryName}. `
      : "";
    const titleText =
      typeof (firstReviewItem as Record<string, unknown>).title === "string"
        ? String((firstReviewItem as Record<string, unknown>).title)
        : firstReviewItem.externalId;

    return `Не удалось автоматически добить карточку "${titleText}" [${firstReviewItem.externalId}]. ${wbCategoryText}Какую категорию Ozon выбрать: ${alternatives.join(", ")}?`;
  }

  const failedExternalIds = Array.isArray(job.failedExternalIds)
    ? job.failedExternalIds.map((item) => String(item))
    : [];
  if (failedExternalIds.length > 0) {
    const firstFailed = failedExternalIds[0];
    const error = typeof job.error === "string" ? ` Ошибка: ${job.error}.` : "";
    return `Не удалось автоматически добить карточку [${firstFailed}]. Скажи, что делать с ней: пропустить, повторить позже или задать override/category вручную.${error}`;
  }

  return undefined;
}

function extractAlternativeCategories(
  item: AgentReviewItem
): Array<NonNullable<AgentReviewItem["recommendedCategory"]>> {
  const raw = (item as Record<string, unknown>).alternatives;
  if (!Array.isArray(raw)) {
    return [];
  }

  return raw
    .filter((candidate) => candidate && typeof candidate === "object")
    .map((candidate) => {
      const entry = candidate as Record<string, unknown>;
      return {
        id: typeof entry.id === "number" ? entry.id : 0,
        name: typeof entry.name === "string" ? entry.name : "",
        confidence:
          typeof entry.confidence === "number" ? entry.confidence : undefined,
        descriptionCategoryId:
          typeof entry.descriptionCategoryId === "number"
            ? entry.descriptionCategoryId
            : undefined
      };
    })
    .filter((candidate) => candidate.id > 0 && candidate.name.length > 0);
}

function dedupeReviewCandidates(
  item: AgentReviewItem
): Array<NonNullable<AgentReviewItem["recommendedCategory"]>> {
  const candidates = [item.recommendedCategory, ...extractAlternativeCategories(item)].filter(isDefined);
  const seen = new Set<string>();

  return candidates.filter((candidate) => {
    const key = `${candidate.id}:${candidate.descriptionCategoryId ?? 0}`;
    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

function pickForcedReviewCandidate(
  item: AgentReviewItem,
  candidates: Array<NonNullable<AgentReviewItem["recommendedCategory"]>>
): NonNullable<AgentReviewItem["recommendedCategory"]> | undefined {
  const title = normalizeReviewText(item.title);
  const category = normalizeReviewText(item.wbCategoryName);

  if (category.includes("педикюрные наборы") && title.includes("сменные файлы")) {
    return {
      id: 94480,
      name: "Файл",
      descriptionCategoryId: 17029023,
      confidence: 0.97
    };
  }

  if (category.includes("москитные сетки") && title.includes("москит")) {
    return {
      id: 92774,
      name: "Сетка садовая",
      descriptionCategoryId: 17028745,
      confidence: 0.9
    };
  }

  if (category.includes("гирлянды интерьерные") && title.includes("гирлянд")) {
    return {
      id: 95446,
      name: "Гирлянда растяжка",
      descriptionCategoryId: 200001175,
      confidence: 0.9
    };
  }

  const domainTargetNames = [
    "Флакон косметический",
    "Рогатка",
    "Щетка косметическая",
    "Шланг поливочный",
    "Салфетки для уборки",
    "Тендерайзер, молоток для мяса",
    "Палитра",
    "Массажер ручной",
    "Массажер МФР"
  ];

  for (const targetName of domainTargetNames) {
    const match = candidates.find(
      (candidate) => normalizeReviewText(candidate.name) === normalizeReviewText(targetName)
    );
    if (!match) {
      continue;
    }

    if (isCategoryTitleCompatible(category, title, targetName)) {
      return {
        ...match,
        confidence: Math.max(match.confidence ?? 0, 0.85)
      };
    }
  }

  if (category.includes("игрушки для животных")) {
    const petToy = candidates.find((candidate) =>
      normalizeReviewText(candidate.name).includes("игрушка для животных")
    );
    if (petToy) {
      return {
        ...petToy,
        confidence: Math.max(petToy.confidence ?? 0, 0.9)
      };
    }
  }

  return undefined;
}

function pickLexicalReviewCandidate(
  item: AgentReviewItem,
  candidates: Array<NonNullable<AgentReviewItem["recommendedCategory"]>>
): NonNullable<AgentReviewItem["recommendedCategory"]> | undefined {
  const title = normalizeReviewText(item.title);
  const category = normalizeReviewText(item.wbCategoryName);
  const scored = candidates
    .map((candidate) => ({
      candidate,
      score: scoreReviewCandidate(title, category, normalizeReviewText(candidate.name))
    }))
    .sort((left, right) => right.score - left.score);

  const best = scored[0];
  if (!best || best.score < 3) {
    return undefined;
  }

  return {
    ...best.candidate,
    confidence: Math.max(best.candidate.confidence ?? 0, 0.76)
  };
}

function scoreReviewCandidate(title: string, category: string, candidateName: string): number {
  const haystack = `${category} ${title}`;
  const candidateTokens = candidateName.split(" ").filter((token) => token.length > 2);
  let score = 0;

  for (const token of candidateTokens) {
    if (haystack.includes(token)) {
      score += 2;
    }
  }

  if (candidateName.includes("массажер") && title.includes("массаж")) {
    score += 2;
  }

  if (candidateName.includes("флакон") && title.includes("флакон")) {
    score += 2;
  }

  if (candidateName.includes("щетка") && title.includes("щетк")) {
    score += 2;
  }

  if (candidateName.includes("шланг") && title.includes("шланг")) {
    score += 2;
  }

  if (candidateName.includes("палитр") && title.includes("палитр")) {
    score += 2;
  }

  return score;
}

function isCategoryTitleCompatible(category: string, title: string, targetName: string): boolean {
  const normalizedTarget = normalizeReviewText(targetName);

  if (normalizedTarget.includes("флакон") && (category.includes("флакон") || title.includes("флакон"))) {
    return true;
  }

  if (normalizedTarget.includes("рогатк") && (category.includes("рогатк") || title.includes("рогатк"))) {
    return true;
  }

  if (normalizedTarget.includes("щетк") && (category.includes("щетк") || title.includes("щетк"))) {
    return true;
  }

  if (normalizedTarget.includes("шланг") && (category.includes("шланг") || title.includes("шланг"))) {
    return true;
  }

  if (normalizedTarget.includes("тендерайзер") && (category.includes("тендерайзер") || title.includes("мяс"))) {
    return true;
  }

  if (normalizedTarget.includes("палитр") && (category.includes("палитр") || title.includes("палитр"))) {
    return true;
  }

  if (normalizedTarget.includes("массажер") && (category.includes("массаж") || title.includes("массаж"))) {
    return true;
  }

  if (normalizedTarget.includes("салфет") && (category.includes("салфет") || title.includes("салфет"))) {
    return true;
  }

  return false;
}

function normalizeReviewText(value?: string): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isDefined<T>(value: T | undefined | null): value is T {
  return value !== undefined && value !== null;
}
