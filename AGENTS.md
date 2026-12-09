# AGENTS.md

Guidance for AI coding agents working in `trip-planner` (Mastra v1 + Turso LibSQL).

## Overview

`trip-planner` is a security-hardened **Mastra v1** AI Trip Planner backed by **Turso (LibSQL)**. It elicits traveler constraints and priorities, runs parallel read-only travel/geo/weather/FX searches with TTL caching, isolates untrusted scraped web content in a zero-tool quarantine extractor, computes **3 Pareto-optimal packages** (*Priority Champion*, *Balanced Value*, *Low-Friction Comfort*), and supports verified deep-link handoff as well as Human-in-the-Loop (`suspend()` / `resume()` / `bail()`) sandbox reservations via **Duffel Test Mode** and **LiteAPI Sandbox**.

- **Runtime**: Node.js `>= 22.13.0`, TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`), ESM (`"type": "module"`).
- **Root Mastra entry**: [`src/mastra/index.ts`](src/mastra/index.ts)
- **Architecture docs**: `docs/README.md` and `docs/01-*` through `docs/08-*`, local only (gitignored, so absent in fresh clones). They are the original blueprint; `src/mastra/` is the source of truth, and `docs/README.md` lists the superseded decisions.

## Common Commands

```bash
npm run typecheck     # tsc --noEmit
npx vitest run        # Run unit, security, and workflow regression tests
npx mastra build      # Build Mastra bundle (requires valid env or test/CI env vars)
npm run dev           # Start local Mastra Studio and API server
```

Run `npm run typecheck` and `npx vitest run` after any code change. Also run `npx mastra build` whenever you modify `src/mastra/index.ts`, agents, workflows, tools, storage, or `src/mastra/config/env.ts`.

## Repository Map

- `src/mastra/index.ts` — Root `Mastra` instance (`storage`, `server.auth`, `backgroundTasks`, `agents`, `workflows`, `scorers`). Only `tripConciergeSupervisor` is registered as an agent; sub-agents are reachable only through it, so they cannot be called directly to bypass its rate limit and LLM guards.
- `src/mastra/config/env.ts` — Zod env schema and hard sandbox invariant (`SANDBOX_ONLY=true`, `ENABLE_LIVE_BOOKINGS=false` unless `ALLOW_UNSAFE_LIVE_OVERRIDE=true`).
- `src/mastra/schemas/` — Shared Zod v4 contracts (`trip.ts`, `booking.ts`).
- `src/mastra/storage/` — Single shared `LibSQLStore`/`libsqlClient` (`libsql.ts`), idempotent DDL + `ensureMigrations()` (`migrations.ts`), and `trip_search_cache` TTL helpers (`cache.ts`).
- `src/mastra/memory/trip-memory.ts` — `tripMemory` (`WorkingMemory` only; semantic recall deliberately off).
- `src/mastra/llm/free-model-router.ts` — Role-based model waterfall (`orchestrator`, `intake`, `recommender`, `quarantine_extract`, `security_guard`, `narrator`), `modelChainFor(role)`, `freeTierErrorProcessors()`, and `provider_quota_state` cooldowns recorded on HTTP 429.
- `src/mastra/security/` — `MastraJwtAuth` + ownership checks (`auth.ts`), Turso token-bucket rate limits (`rate-limiter.ts`), SSRF guard (`ssrf-guard.ts`), salted audit logger (`audit-logger.ts`), `ChatBurstLimiter` + `tripInputProcessors` + `deterministicInputProcessors`, and `LinkGroundingOutputProcessor` (streamed and final output).
- `src/mastra/links/` — Deterministic deep-link builders (`deep-link-builders.ts`) and 3-tier `LinkVerifier` + `VerifiedUrlRegistry` (`link-verifier.ts`).
- `src/mastra/tools/` — Read-only search/geo/weather/FX tools (`flight-search.ts`, `stay-search.ts`, `car-search.ts`, `geo-weather-fx.ts`, `attractions-nuances.ts`).
- `src/mastra/adapters/` — Swappable booking adapters (`duffel-test-adapter.ts`, `liteapi-sandbox-adapter.ts`, `car-rental-adapter.ts`).
- `src/mastra/domain/` — Pure deterministic logic: Haversine `<= 2.5 km` day clustering (`spatial-clustering.ts`), 3-package Pareto scorer (`pareto-optimizer.ts`), candidate bundles + EUR-calibrated estimates + HITL price-drift math (`trip-pricing.ts`), and flexible dates (`flexible-dates.ts`).
- `src/mastra/agents/` — `tripConciergeSupervisor`, `intakePriorityAgent`, `quarantineExtractorAgent`, `itineraryNarratorAgent`.
- `src/mastra/workflows/trip-planning-workflow.ts` — Main `createWorkflow` graph with `.parallel()`, `.branch()`, `suspend()`, `resume()`, and `bail()`.
- `src/mastra/evals/trip-scorers.ts` — `linkGroundingScorer`, `budgetMathScorer`, `priorityAlignmentScorer`.
- `tests/` — `tests/unit/`, `tests/security/`, `tests/workflow/`.

## Mandatory Invariants

1. **Mastra v1 APIs only**:
   - Use `requestContext` (never `runtimeContext`), `createRun()` (never `createRunAsync()`), `listWorkflows()` (never `getWorkflows()`), Supervisor `agents: { ... }` + `workflows: { ... }` (never `.network()`), and `message.content.parts` in `Processor` hooks.
2. **Single shared LibSQL connection pool**:
   - Reuse `libsqlClient` and `storage` (`trip-planner-storage`) from `src/mastra/storage/libsql.ts` across all Mastra internals, caches, rate limits, quotes, and audit logs. Do not create extra `LibSQLStore` / `LibSQLVector` instances (`LibSQLVector` cannot share the client, which is why semantic recall is off).
3. **Hard sandbox & HITL booking locks**:
   - Preserve `SANDBOX_ONLY=true` and `ENABLE_LIVE_BOOKINGS=false` enforcement in `env.ts` and adapters (`duffel_test_` token prefix and sandbox endpoints).
   - On `hitl-booking-gate` `resume()`, preserve actor ownership (`assertQuoteOwnership`), CSPRNG `confirmationNonce` + expiry checks, `idempotencyKey` (`${runId}:${stepId}:${itemType}`), `> 5%` price-drift / `maxApprovedCents` re-suspend, and `bail()` on decline.
4. **Zero LLM-constructed URLs**:
   - Every outbound booking/checkout/info URL must originate from `deep-link-builders.ts` or verified API responses classified by `LinkVerifier` and stored in `verifiedUrlRegistry`.
   - Keep `LinkGroundingOutputProcessor` active on `tripConciergeSupervisor` and `itineraryNarratorAgent`; it must ground both `processOutputStream` and `processOutputResult`. Verified URLs are persisted per user (`persistVerifiedUrls`) so later requests stay grounded. Never probe WAF-protected OTAs directly with raw `GET`.
5. **Prompt injection & PII isolation**:
   - Wrap untrusted scraped web text in `<untrusted_web_data>` and extract exclusively via `quarantineExtractorAgent` (`tools: {}` + `QuarantineExtractionSchema` + `sanitizeQuarantineExtraction`).
   - Preserve `tripInputProcessors` ordering: `UnicodeNormalizer` -> `DeterministicPiiScrubber` -> `PromptInjectionDetector` -> `ModerationProcessor` (PII never reaches a third-party guard model). The supervisor prepends `ChatBurstLimiter`. LLM guards use the `security_guard` chain with `errorStrategy: 'strict'` and `lastMessageOnly: true`.
   - Never store regulated PII (passports, DOBs, street addresses, payment cards) in `tripMemory` (`WorkingMemory`) or raw `userId`/secrets in `security_audit_logs` (always use salted `user_hash`).
6. **Outbound fetch & quota discipline**:
   - Enforce `assertSafeOutboundUrl` and `AbortSignal.timeout(6500)` on external HTTP calls.
   - Check `trip_search_cache` before calling external search APIs.
   - Route agent models through `modelChainFor(role)` and pass `errorProcessors: freeTierErrorProcessors()`. Waterfall IDs must exist in Mastra's provider registry (a unit test checks this), and keyless providers are filtered out because Mastra throws instead of falling back on a missing API key. `429`s are recorded in `provider_quota_state` and are not retried on the same model.

## Coding & Verification Rules

- Keep business math (Pareto weights, currency conversions, Haversine clustering, deep-link formatting) in deterministic TypeScript modules under `src/mastra/domain/` and `src/mastra/links/`, not in LLM prompts.
- Treat `src/mastra/schemas/trip.ts` and `src/mastra/schemas/booking.ts` as shared contracts; update downstream callers and schema tests together if changing them.
- Never commit `.env` or real API tokens; update `.env.example` if adding new environment variables.
- Never weaken or skip assertions in `tests/security/` or `tests/workflow/`.
