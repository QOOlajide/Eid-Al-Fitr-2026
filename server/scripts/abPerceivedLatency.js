#!/usr/bin/env node
/**
 * A/B perceived latency: non-stream full wait vs SSE time-to-first-chunk.
 *
 * This script does NOT import rag.js. It is an HTTP client: it POSTs to
 * HOST/api/rag/search. The live server (routes/rag.js) handles the request and,
 * for Accept: text/event-stream, writes SSE frames named `chunk` / `done` / `error`.
 *
 * Design (per trial pair):
 *   A = Accept: application/json  → perceived = time until full body (TTLT-style wait)
 *   B = Accept: text/event-stream → perceived = time until first non-empty event: chunk (TTFT)
 *   A then B on the same question intent (unique suffixes bust answer cache).
 *
 * PAIRS = how many A/B comparisons to run (default 20). One pair is noisy; many
 * pairs let you report p50/p95 instead of a single lucky/unlucky run.
 *
 * Pacing (GAP_MS / WITHIN_PAIR_GAP_MS) — not from a published "use 4s/6s" recipe:
 *   - WITHIN_PAIR_GAP_MS (default 4000): sleep between A and B of the same pair
 *   - GAP_MS (default 6000): sleep after a full pair before the next pair
 *   Why sleep at all: each pair hits /api/rag/search twice; that path embeds +
 *   generates via Gemini. Exceeding project RPM/TPM/RPD returns 429.
 *   Docs: https://ai.google.dev/gemini-api/docs/rate-limits
 *   Exact RPM is project/tier/model-specific (AI Studio → Rate limits). The
 *   defaults here are cautious local choices (~stay under a free-tier-ish RPM),
 *   not official constants. Raise them if you see 429; lower them if your tier allows.
 *
 * Metric definitions follow common LLM streaming practice:
 *   - Google Cloud glossary: TTFT vs TTLT
 *     https://docs.cloud.google.com/docs/ai-ml/generative-ai/glossary
 *   - NVIDIA AIPerf: TTFT = first content after request start (user-perceived responsiveness)
 *     https://docs.nvidia.com/aiperf/reference/ai-perf-metrics-reference
 *   - NVIDIA NIM: ignore empty first chunks when measuring TTFT
 *     https://docs.nvidia.com/nim/benchmarking/llm/metrics
 *   - Client-side clock (includes network), first non-empty content only
 *
 * Usage:
 *   node server/scripts/abPerceivedLatency.js
 *   PAIRS=20 GAP_MS=6000 WITHIN_PAIR_GAP_MS=4000 HOST=https://... node server/scripts/abPerceivedLatency.js
 */
'use strict';

const HOST = (process.env.HOST || 'https://eid-al-fitr-2026-jeuq.vercel.app').replace(/\/$/, '');
const PAIRS = Math.max(1, Number(process.env.PAIRS || 20));
const GAP_MS = Math.max(3000, Number(process.env.GAP_MS || 6000));
const WITHIN_PAIR_GAP_MS = Math.max(2000, Number(process.env.WITHIN_PAIR_GAP_MS || 4000));
const CLIENT_TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 25000);

const TEMPLATES = [
  'What is Eid al-Fitr?',
  'How is zakat al-fitr calculated?',
  'What are the pillars of Islam?',
  'How do I perform wudu correctly?',
  'What breaks the fast during Ramadan?',
  'What is the significance of Laylat al-Qadr?',
  'How is the Eid prayer performed?',
  'What is the ruling on fasting while traveling?',
  'What is the meaning of Tawheed?',
  'What is Sadaqah and how does it differ from zakat?',
  'What is the importance of Jumuah prayer?',
  'What are the etiquettes of making dua?',
  'What is the night journey Isra and Miraj?',
  'What are the rights of parents in Islam?',
  'What is the meaning of Taqwa?',
  'How do Muslims perform ghusl?',
  'What is the ruling on eating halal meat?',
  'What is Shahada?',
  'What is the virtue of reciting Ayat al-Kursi?',
  'How should Muslims treat their neighbors?',
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pct(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i];
}

function median(arr) {
  return pct(arr, 50);
}

async function runNonStream(query) {
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);
  try {
    const res = await fetch(`${HOST}/api/rag/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query }),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null);
    const totalMs = Date.now() - t0;
    const ok = res.ok && Boolean(body?.data?.answer);
    return {
      ok,
      perceivedMs: totalMs,
      totalMs,
      sources: body?.data?.sources?.length ?? 0,
      error: ok ? null : `HTTP ${res.status} ${body?.error || body?.message || ''}`.trim(),
    };
  } catch (e) {
    return {
      ok: false,
      perceivedMs: null,
      totalMs: Date.now() - t0,
      sources: 0,
      error: e.name === 'AbortError' ? 'client-timeout' : e.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function runStream(query) {
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);
  try {
    const res = await fetch(`${HOST}/api/rag/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ query }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        perceivedMs: null,
        totalMs: Date.now() - t0,
        sources: 0,
        chunks: 0,
        error: `HTTP ${res.status} ${text.slice(0, 120)}`,
      };
    }

    // First non-empty content chunk = TTFT (NVIDIA AIPerf / NIM: ignore empty first chunks).
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let firstChunkMs = null;
    let done = null;
    let streamError = null;
    let chunks = 0;

    while (true) {
      const { done: finished, value } = await reader.read();
      if (finished) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = (frame.match(/^event:\s*(.*)$/m) || [])[1]?.trim();
        const dataLine = (frame.match(/^data:\s*(.*)$/m) || [])[1];
        if (!event || dataLine == null) continue;
        let data;
        try {
          data = JSON.parse(dataLine);
        } catch {
          continue;
        }
        if (event === 'chunk' && typeof data.text === 'string' && data.text.length > 0) {
          if (firstChunkMs == null) firstChunkMs = Date.now() - t0;
          chunks += 1;
        } else if (event === 'done') {
          done = data;
        } else if (event === 'error') {
          streamError = data.message || 'stream error';
        }
      }
    }

    const totalMs = Date.now() - t0;
    const ok = !streamError && Boolean(done?.data?.answer);
    return {
      ok,
      perceivedMs: firstChunkMs,
      totalMs,
      sources: done?.data?.sources?.length ?? 0,
      chunks,
      error: streamError || (ok ? null : firstChunkMs == null ? 'no-chunk-before-done (cache?)' : 'incomplete'),
      cacheLikely: firstChunkMs == null && ok && totalMs < 800,
    };
  } catch (e) {
    return {
      ok: false,
      perceivedMs: null,
      totalMs: Date.now() - t0,
      sources: 0,
      chunks: 0,
      error: e.name === 'AbortError' ? 'client-timeout' : e.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const n = Math.min(PAIRS, TEMPLATES.length);
  console.log('\nA/B perceived latency (A=non-stream full wait, B=SSE TTFT)');
  console.log(`HOST=${HOST}  pairs=${n}  gap=${GAP_MS}ms  withinPairGap=${WITHIN_PAIR_GAP_MS}ms`);
  console.log('Order: A then B back-to-back per template; unique suffixes bust answer cache.\n');

  const rows = [];
  for (let i = 0; i < n; i++) {
    const base = TEMPLATES[i];
    const suffix = `${Date.now()}-${i}`;
    const qA = `${base} [A-${suffix}]`;
    const qB = `${base} [B-${suffix}]`;

    process.stdout.write(`[${i + 1}/${n}] A non-stream ... `);
    const a = await runNonStream(qA);
    console.log(a.ok ? `ok perceived=${a.perceivedMs}ms` : `FAIL ${a.error}`);

    await sleep(WITHIN_PAIR_GAP_MS);

    process.stdout.write(`[${i + 1}/${n}] B stream     ... `);
    const b = await runStream(qB);
    console.log(
      b.ok && b.perceivedMs != null
        ? `ok ttft=${b.perceivedMs}ms total=${b.totalMs}ms chunks=${b.chunks}`
        : `FAIL ${b.error}`
    );

    rows.push({ i: i + 1, template: base, a, b });
    if (i < n - 1) await sleep(GAP_MS);
  }

  const paired = rows.filter((r) => r.a.ok && r.b.ok && r.b.perceivedMs != null);
  const aPerc = paired.map((r) => r.a.perceivedMs);
  const bPerc = paired.map((r) => r.b.perceivedMs);
  const bTotal = paired.map((r) => r.b.totalMs);
  const cuts = paired.map((r) => 1 - r.b.perceivedMs / r.a.perceivedMs);

  console.log('\n=== summary ===');
  console.log(`paired successes: ${paired.length}/${n}`);
  console.log(`failures: ${n - paired.length}`);
  if (!paired.length) {
    console.log('No successful pairs; cannot compute cut %.');
    process.exit(1);
  }

  console.log('\nNon-stream perceived wait (blank until full JSON):');
  console.log(`  p50=${median(aPerc)}ms  p95=${pct(aPerc, 95)}ms`);
  console.log('Stream TTFT (first non-empty chunk):');
  console.log(`  p50=${median(bPerc)}ms  p95=${pct(bPerc, 95)}ms`);
  console.log('Stream total (TTLT-style):');
  console.log(`  p50=${median(bTotal)}ms  p95=${pct(bTotal, 95)}ms`);

  const cutP50 = median(cuts);
  const cutP95 = pct(cuts, 95);
  console.log('\nPerceived cut vs non-stream (1 - TTFT/nonStreamWait):');
  console.log(`  p50=${(cutP50 * 100).toFixed(0)}%  p95=${(cutP95 * 100).toFixed(0)}%`);
  console.log(
    `\nResume-safe line: median perceived wait ${median(aPerc)}ms → ${median(bPerc)}ms ` +
      `(~${(cutP50 * 100).toFixed(0)}% sooner to first visible text with SSE; n=${paired.length}).`
  );
  console.log('Note: A preceded B within each pair (possible mild retrieve warm-up for B).\n');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
