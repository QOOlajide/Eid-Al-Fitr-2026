# Remaining Plan — Get Search Working in Production


### 7. Gemini latency levers (later — don’t block Search)
Source: [Consumption options — Latency](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/deploy/consumption-options)

**Already shipped**
- [x] Right model (`gemini-3.5-flash-lite` + lite fallback)
- [x] Thinking budget (`GEMINI_THINKING_LEVEL=LOW`)
- [x] Streaming (`:streamGenerateContent?alt=sse` + client `Accept: text/event-stream`)

**Parked for a later latency slice** (re-measure TTFT/TTLT with `abPerceivedLatency.js` after each change)
- [ ] Reduce prompt size: lower `RAG_TOP_K` and/or truncate chunk text injected into the prompt (Google: shorter prompts reduce TTFT)
- [ ] Limit output tokens: concise instruction in prompt + optional `maxOutputTokens` (Google: fewer tokens → faster TTLT; watch mid-sentence cuts)
- [ ] Provisioned Throughput only if PayGo cold-start/queue variance becomes a prod issue
- [ ] Stream/generate `withRetries` + concurrency/pacing for Gemini 429s under load

**A/B probe notes** (`server/scripts/abPerceivedLatency.js`)
- Client-only HTTP probe against prod `/api/rag/search` (does not import `rag.js`).
- `PAIRS` = number of A/B runs; report p50/p95, not one trial.
- `WITHIN_PAIR_GAP_MS` / `GAP_MS` are cautious local sleeps to reduce Gemini `429`s (RPM/TPM/RPD). Exact ms defaults are **not** from Google docs — see [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits) and the script header.

## Suggested order (don’t multitask)
1. Push current code  
2. Server deploy + env (`CLIENT_URL`, Gemini, Qdrant, DB)  
3. Ingest into Qdrant Cloud  
4. Client `REACT_APP_SERVER_URL` + redeploy  
5. Fix remaining `fetch` callers  
6. Click Search end-to-end  

## Standup status template
- **Done:** dual-mode Express export; prod CORS requires `CLIENT_URL`; 404→500 order  
- **Doing:** wire frontend `REACT_APP_SERVER_URL` + server env / Qdrant Cloud  
- **Blocked:** (e.g. waiting on Qdrant Cloud account / Neon URL)
