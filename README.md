# Pere Marketplace Bridge

Lightweight API-first service for moving product cards between marketplaces.

## Current v1 direction

- Pull product cards from Wildberries Seller API.
- Normalize cards into an internal JSON shape.
- Auto-match Wildberries categories to Ozon categories at runtime.
- Convert normalized cards into Ozon import JSON.
- Optionally push only high-confidence payloads to Ozon Seller API.
- Expose its own HTTP API so a UI can be added later.

## Why this shape

Direct `WB -> Ozon` mapping is too rigid. Ozon requires category-specific attributes, so the service uses an internal canonical model:

`Wildberries raw -> normalized product -> Ozon payload`

For category mapping it uses a 4-level pipeline:

- runtime lookup of Ozon categories and attributes
- local WB to Ozon category cache
- confidence-based routing: auto / suggest / block
- memory of successful confirmed mappings

That keeps the next steps cheap:

- add `Ozon -> WB`
- add more marketplaces
- add a UI without touching marketplace adapters

## Suggested stack

- Node.js 24 LTS
- TypeScript
- Fastify
- native `fetch`

## Endpoints

- `GET /health`
- `GET /api/v1/marketplaces`
- `POST /api/v1/mapping/wb-to-ozon/suggest`
- `POST /api/v1/mapping/wb-to-ozon/confirm`
- `POST /api/v1/sync/wb-to-ozon`
- `POST /api/v1/transform/wb-to-ozon`
- `POST /api/v1/jobs/wb-to-ozon`
- `GET /api/v1/jobs/:id`
- `POST /api/v1/jobs/:id/resume`
- `POST /api/v1/agent/chat`

## Environment

Copy `.env.example` to `.env` and fill credentials.

## Mapping decisions

- confidence `> 0.9`: send automatically
- confidence `0.6 - 0.9`: return as suggestion for UI
- confidence `< 0.6`: block

## Dictionary cache

Ozon dictionary values are cached by `category_id + attribute_id` to avoid repeated API calls during one or many sync runs.

The same persistent cache file is also used for Ozon category tree and category attributes, so lookup data survives service restarts.

## Job mode

There is now a lightweight transfer job layer on top of the WB to Ozon pipeline.

- `POST /api/v1/jobs/wb-to-ozon` starts a transfer job
- Jobs support `all`, `limit`, `externalIds`, `wbCategoryId`, `wbCategoryName`, `batchSize`, and `forceRetry`
- The job auto-tries alternative Ozon categories before stopping for review
- Progress is real and persisted: `processedCount`, `totalCount`, `completedBatchCount`, `batchCount`
- Completed item ids are checkpointed so a resumed job does not restart from zero
- `POST /api/v1/jobs/:id/resume` resumes a failed or interrupted job from its saved checkpoint
- If review is still needed, the result includes a plain-text `reviewMessage`
- That message can be shown in chat now and moved to a UI later without changing the transfer logic

## Agent mode

OpenRouter-based tool calling is supported through `POST /api/v1/agent/chat`.

- The model can create transfer jobs
- It can poll job status
- It can store confirmed category mappings
- It can store manual attribute overrides

Use `OPENROUTER_API_KEY` and optionally override `OPENROUTER_MODEL`.

## Important limitation

Ozon product creation still depends on category-specific attributes. This repository now performs runtime category and attribute lookup plus local learning, but some categories will still need manual confirmation before automatic sending becomes safe.
