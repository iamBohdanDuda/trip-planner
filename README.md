# Mastra v1 Trip Planner (Free-Tier & Turso Durable Architecture)

A security-hardened, low-cost **Mastra v1** AI Trip Planner built for **Mastra Cloud Free Tier** and **Turso (LibSQL)**. It elicits explicit traveler priorities, fans out read-only travel/geo/weather/FX searches in parallel, isolates untrusted web content inside a zero-tool quarantine extractor, computes **3 Pareto-optimal packages** (*Priority Champion*, *Balanced Value*, *Low-Friction Comfort*), and supports both verified deep-link handoff and Human-in-the-Loop (`suspend()` / `resume()` / `bail()`) sandbox reservations via **Duffel Test Mode** and **LiteAPI Sandbox**.

---

## Architecture Highlights

- **Mastra v1 Primitives**: Root instance in [`src/mastra/index.ts`](src/mastra/index.ts) registers `tripConciergeSupervisor` (Supervisor `agents` map + `tripPlanningWorkflow` with background task support), `intakePriorityAgent`, `quarantineExtractorAgent` (`tools: {}`), `itineraryNarratorAgent`, `trip-planning-workflow`, and 3 `createScorer` evaluators (`linkGroundingScorer`, `budgetMathScorer`, `priorityAlignmentScorer`).
- **Single Shared Turso Pool**: One `LibSQLStore` (`trip-planner-storage`) and one `LibSQLVector` (`trip-planner-vectors`) share `TURSO_DATABASE_URL`, staying well within Mastra Cloud Free Tier's **5-connection** limit.
- **4-Layer `$0/month` Security**:
  1. `MastraJwtAuth` (`HS256`) + owner/nonce checks + Turso token-bucket rate limits (`12 req/min`, `15 uncached searches/day`).
  2. `UnicodeNormalizer` → Groq `PromptInjectionDetector` → `ModerationProcessor` → `DeterministicPiiScrubber` + zero-tool `quarantineExtractorAgent` for `<untrusted_web_data>`.
  3. SSRF guard (`assertSafeOutboundUrl`), `SANDBOX_ONLY=true` & `ENABLE_LIVE_BOOKINGS=false` locks, and 3-tier `LinkVerifier`.
  4. `LinkGroundingOutputProcessor` + salted `sha256(userId + AUDIT_LOG_SALT)` records in `security_audit_logs`.

---

## Prerequisites & Zero-Credit-Card Setup

- **Node.js**: `>= 22.13.0`
- **Accounts (no credit card required)**:
  1. **Mastra Cloud** (Free Tier) & **Turso** (`TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`)
  2. **Google AI Studio** (`GOOGLE_GENERATIVE_AI_API_KEY` — Gemini + `google/gemini-embedding-001`)
  3. **Groq Console** (`GROQ_API_KEY`)
  4. Optional fallback LLMs: `NVIDIA_API_KEY` (`ALLOW_NVIDIA_EVAL=true`), `CEREBRAS_API_KEY`, `OPENROUTER_API_KEY`
  5. Free Travel/Geo APIs: `SERPAPI_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY`, `FIRECRAWL_API_KEY`, `GEOAPIFY_API_KEY`, optional `JINA_API_KEY`
  6. Sandbox booking adapters: `DUFFEL_ACCESS_TOKEN` (`duffel_test_...`) and `LITEAPI_API_KEY` (`sand_...`)

See [`.env.example`](.env.example) and [`docs/07-verification-and-env-checklist.md`](docs/07-verification-and-env-checklist.md) for the full provisioning checklist.

---

## Local Setup & Verification

```bash
npm install
cp .env.example .env
# Populate secrets & free-tier keys in .env (keep SANDBOX_ONLY="true" and ENABLE_LIVE_BOOKINGS="false")

npm run typecheck
npx vitest run
npx mastra build
```

To run the local Mastra Studio and API server:

```bash
npm run dev
```

Custom tables (`trip_search_cache`, `provider_quota_state`, `rate_limit_buckets`, `booking_quotes`, `security_audit_logs`) are created idempotently by `runMigrations()` on workflow startup.

---

## Mastra Cloud Free Tier Deployment

### 1. Provision Remote Turso Database

Create a Turso database via Mastra Cloud or the Turso CLI:

```bash
mastra env db create --kind turso
# or:
turso db create trip-planner
turso db show trip-planner --url
turso db tokens create trip-planner
```

### 2. Configure Mastra Cloud Environment Variables

Set these variables in your Mastra Cloud project environment settings (never commit `.env`):

| Variable | Required Value / Notes |
| :--- | :--- |
| `MASTRA_JWT_SECRET` | 32+ byte random hex string (`openssl rand -hex 32`) |
| `AUDIT_LOG_SALT` | 32+ byte random hex string (`openssl rand -hex 32`) |
| `SANDBOX_ONLY` | `"true"` |
| `ENABLE_LIVE_BOOKINGS` | `"false"` |
| `TURSO_DATABASE_URL` | `libsql://your-db-org.turso.io` |
| `TURSO_AUTH_TOKEN` | Turso auth token |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Google AI Studio key |
| `GROQ_API_KEY` | Groq API key |
| `DUFFEL_ACCESS_TOKEN` | Test mode token (`duffel_test_...`) |
| `LITEAPI_API_KEY` | Sandbox key (`sand_...`) |
| Optional free keys | `SERPAPI_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY`, `FIRECRAWL_API_KEY`, `GEOAPIFY_API_KEY`, `JINA_API_KEY`, `OPENROUTER_API_KEY`, `CEREBRAS_API_KEY`, `NVIDIA_API_KEY`, `ALLOW_NVIDIA_EVAL` |

### 3. Deploy

Push the repository to GitHub with CI passing (`.github/workflows/ci.yml`) and trigger a Mastra Cloud deploy from the linked repository.

---

## Live Smoke Verification (3 Required Flows)

Generate a short-lived `HS256` JWT signed with `MASTRA_JWT_SECRET` for a test user (e.g., `sub: "smoke-user-1"`):

```bash
export MASTRA_BASE_URL="https://<your-mastra-cloud-domain>"
export TEST_JWT="$(node -e '
const crypto = require("crypto");
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const h = b64({ alg: "HS256", typ: "JWT" });
const p = b64({ sub: "smoke-user-1", iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000) + 3600 });
const s = crypto.createHmac("sha256", process.env.MASTRA_JWT_SECRET).update(`${h}.${p}`).digest("base64url");
console.log(`${h}.${p}.${s}`);
')"
```

### Flow 1: Links-Only Flow (`links_only`)

Start `trip-planning-workflow` with `"4 days in Lisbon from Warsaw in May, prioritize flight price, links only"`:

```bash
curl -sS -X POST "$MASTRA_BASE_URL/api/workflows/trip-planning-workflow/start-async" \
  -H "Authorization: Bearer $TEST_JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "inputData": {
      "userId": "smoke-user-1",
      "originIata": "WAW",
      "destinationCity": "Lisbon",
      "destinationIata": "LIS",
      "departDate": "2026-05-10",
      "returnDate": "2026-05-14",
      "adults": 2,
      "children": 0,
      "currency": "EUR",
      "primaryPriority": "flight_price",
      "needCarRental": false,
      "stayType": "apartment",
      "bookingIntent": "links_only"
    }
  }'
```

**Expected**: `status: "success"`, `result.status: "completed_links_delivered"`, 3 packages (`package_a`, `package_b`, `package_c`), and verified working links with `0` hallucinated URLs.

### Flow 2: HITL Approve Flow (`sandbox_book_with_approval`)

Start a run with `"bookingIntent": "sandbox_book_with_approval"` (saving the returned `runId`, `confirmationNonce`, and `quotedTotalCents` from `steps["hitl-booking-gate"].suspendPayload`):

```bash
curl -sS -X POST "$MASTRA_BASE_URL/api/workflows/trip-planning-workflow/resume-async?runId=$RUN_ID" \
  -H "Authorization: Bearer $TEST_JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "step": "hitl-booking-gate",
    "resumeData": {
      "decision": "approve",
      "selectedPackageId": "package_a",
      "bookFlights": true,
      "bookStay": true,
      "maxApprovedCents": 250000,
      "confirmationNonce": "'"$CONFIRMATION_NONCE"'",
      "ephemeralTravelerContact": {
        "fullName": "Ada Lovelace",
        "email": "ada@example.test"
      }
    }
  }'
```

**Expected**: Initial `start-async` returns `status: "suspended"` (persisted in Turso); `resume-async` returns `status: "success"`, `result.status: "sandbox_booked"`, and Duffel Test (`duffel_test`) / LiteAPI Sandbox (`liteapi_sandbox`) booking references.

### Flow 3: HITL Decline Flow (`bail()`)

Start a second `sandbox_book_with_approval` run and resume with `decision: "decline"`:

```bash
curl -sS -X POST "$MASTRA_BASE_URL/api/workflows/trip-planning-workflow/resume-async?runId=$RUN_ID_DECLINE" \
  -H "Authorization: Bearer $TEST_JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "step": "hitl-booking-gate",
    "resumeData": {
      "decision": "decline",
      "bookFlights": false,
      "bookStay": false,
      "maxApprovedCents": 0,
      "confirmationNonce": "'"$CONFIRMATION_NONCE_DECLINE"'"
    }
  }'
```

**Expected**: Exits cleanly via `bail()` with `result.status: "declined_links_delivered"` and verified working links.

### Audit & Observability Post-Check

Verify `security_audit_logs` in Turso records `HITL_SUSPENDED`, `HITL_APPROVED`, and `HITL_BAILED` using only salted `user_hash` (zero raw PII or secrets), and confirm Mastra Cloud observability volume stays comfortably under the `100k/mo` free ceiling.
