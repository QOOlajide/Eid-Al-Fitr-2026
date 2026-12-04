const { createDeadline, BUDGET } = require('./deadline');
const { trace, SpanStatusCode } = require('@opentelemetry/api');
const axios = require('axios');
const { RAGSearch } = require('../models');
const { embedText } = require('./embeddingService');
const vectorStore = require('./vectorStore');
const { geminiGenerateText } = require('./geminiRestClient');
const cheerio = require('cheerio');
const crypto = require('crypto');
const { makeQueryId, logRetrievalEvent, logAnswerEvent } = require('./ragEval');
const { classifyQuery, isLowRelevance } = require('./queryGuardrail');

const tracer = trace.getTracer('eid-rag-service');

async function withSpan(name, attributes, fn) {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err?.message || String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}

// Current Gemini API defaults (Nov 2026). gemini-2.0-flash is shut down.
// https://aistudio.google.com/docs/models
const GEMINI_CHAT_MODEL = process.env.GEMINI_CHAT_MODEL || 'gemini-3.5-flash-lite';
const DEFAULT_FALLBACK_MODELS = ['gemini-3.1-flash-lite'];

function getFallbackModels() {
  const envList = (process.env.GEMINI_FALLBACK_MODELS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return envList.length > 0 ? envList : DEFAULT_FALLBACK_MODELS;
}

// Islamic websites to search
const ISLAMIC_WEBSITES = [
  'troid.org',
  'abuiyaad.com',
  'abukhadeejah.com',
  'salafidawahmanchester.com',
];
const ALLOWED_URL_DOMAINS = new Set(ISLAMIC_WEBSITES);

function normalizeHost(host) {
  return String(host || '').toLowerCase().replace(/^www\./, '');
}

function isAllowedUrl(u) {
  try {
    const url = new URL(u);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    return ALLOWED_URL_DOMAINS.has(normalizeHost(url.hostname));
  } catch {
    return false;
  }
}

function chunkText(text, chunkChars = 1400, overlap = 200) {
  const s = String(text || '');
  const out = [];
  if (!s.trim()) return out;
  let i = 0;
  while (i < s.length) {
    const end = Math.min(i + chunkChars, s.length);
    const chunk = s.slice(i, end).trim();
    if (chunk) out.push(chunk);
    if (end >= s.length) break;
    i = Math.max(0, end - overlap);
  }
  return out;
}

async function fetchHtml(url) {
  const res = await axios.get(url, {
    timeout: 20000,
    maxContentLength: 2_000_000, // ~2MB
    headers: {
      'User-Agent': 'Eid-RAG-Bot/0.1',
      Accept: 'text/html,application/xhtml+xml',
    },
    validateStatus: (s) => s >= 200 && s < 400,
  });
  return String(res.data || '');
}

function extractText(html) {
  const $ = cheerio.load(html);
  const title = ($('title').first().text() || '').trim();
  $('script, style, nav, footer, header, noscript').remove();
  const text = $('body').text().replace(/\s+/g, ' ').trim();
  return { title, text };
}

function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

function sha1ToUuid(hex40) {
  const hex = String(hex40 || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  const hex32 = (hex.length >= 32 ? hex.slice(0, 32) : hex.padEnd(32, '0'));
  const bytes = Buffer.from(hex32, 'hex');
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const b = bytes.toString('hex');
  return `${b.slice(0, 8)}-${b.slice(8, 12)}-${b.slice(12, 16)}-${b.slice(16, 20)}-${b.slice(20, 32)}`;
}

class RAGService {
  constructor() {
    this.searchCache = new Map();
    this.cacheTimeout = 30 * 60 * 1000; // 30 minutes
  }

  async searchIslamicKnowledge(query, userId = null, deadlineContext = createDeadline(), onChunk, signal) {
    const startTime = Date.now();
    const queryId = makeQueryId(query);

    return withSpan(
      'rag.search',
      {
        'rag.query_id': queryId,
        'rag.query_length': String(query || '').length,
        'rag.has_deadline': Boolean(deadlineContext),
      },
      async (rootSpan) => {
        try {
          // Pre-retrieval guardrail — block abusive queries, redirect off-topic ones
          const guard = classifyQuery(query);
          rootSpan.setAttribute('rag.guardrail', guard.classification);
          if (guard.response) {
            const result = {
              query,
              answer: guard.response.answer,
              sources: [],
              confidence: guard.response.confidence,
              responseTime: Date.now() - startTime,
              classification: guard.classification,
            };
            logAnswerEvent({
              queryId,
              query,
              answer: guard.response.answer,
              totalLatencyMs: result.responseTime,
              endpoint: 'search',
              extraMeta: { guardrail: guard.classification },
            });
            return result;
          }

          const cacheKey = query.toLowerCase().trim();
          const cacheHit = this.searchCache.has(cacheKey) && (Date.now() - this.searchCache.get(cacheKey).timestamp < this.cacheTimeout);
          rootSpan.setAttribute('rag.cache_hit', cacheHit);
          // #region agent log
          fetch('http://127.0.0.1:7514/ingest/67bf2b39-46de-441a-936b-292271642bbc',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'501fb8'},body:JSON.stringify({sessionId:'501fb8',runId:'run1',hypothesisId:'H5',location:'ragService.js:132',message:'pre-retrieve state',data:{classification:guard.classification,cacheHit},timestamp:Date.now()})}).catch(()=>{});
          // #endregion
          if (this.searchCache.has(cacheKey)) {
            const cached = this.searchCache.get(cacheKey);
            if (Date.now() - cached.timestamp < this.cacheTimeout) {
              return cached.result;
            }
          }

          const { sources: searchResults, _queryId, _fallbackUsed } = await this.retrieve(query, queryId, deadlineContext);
          rootSpan.setAttributes({
            'rag.sources_count': searchResults.length,
            'rag.fallback_used': Boolean(_fallbackUsed),
          });
          
          // Post-retrieval check: if vector scores are all very low, the query
          // likely has no relevant content in our index — skip the LLM call.
          const vectorScores = searchResults.map((s) => s.relevance || 0);
          const lowRelTriggered = !_fallbackUsed && isLowRelevance(vectorScores);
          rootSpan.setAttribute('rag.low_relevance', lowRelTriggered);
          // #region agent log
          fetch('http://127.0.0.1:7514/ingest/67bf2b39-46de-441a-936b-292271642bbc',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'501fb8'},body:JSON.stringify({sessionId:'501fb8',runId:'run1',hypothesisId:'H3,H4',location:'ragService.js:145',message:'post-retrieval guardrail decision',data:{searchResultsLen:searchResults.length,fallbackUsed:Boolean(_fallbackUsed),scores:vectorScores,maxScore:vectorScores.length?Math.max(...vectorScores):0,lowRelTriggered},timestamp:Date.now()})}).catch(()=>{});
          // #endregion
          if (lowRelTriggered) {
            const result = {
              query,
              answer: 'I don\'t have enough relevant information from my trusted sources to answer this question. '
                + 'Try asking about a specific Islamic topic such as prayer, fasting, Eid, Tawheed, or the Sunnah.',
              sources: [],
              confidence: 0.05,
              responseTime: Date.now() - startTime,
              classification: 'low_relevance',
            };
            logAnswerEvent({
              queryId: _queryId || queryId,
              query,
              answer: result.answer,
              totalLatencyMs: result.responseTime,
              endpoint: 'search',
              extraMeta: { guardrail: 'low_relevance', max_score: Math.max(0, ...vectorScores) },
            });
            return result;
          }

          const llmStart = Date.now();
          const answer = await withSpan(
            'rag.generate',
            {
              'rag.llm.primary_model': GEMINI_CHAT_MODEL,
              'rag.sources_count': searchResults.length,
              'rag.llm.streaming': Boolean(onChunk),
            },
            async (llmSpan) => {
              // Time to first chunk = how long the user waits before seeing any text.
              let firstChunkSeen = false;
              const tracedOnChunk = onChunk
                ? (chunk) => {
                    if (!firstChunkSeen) {
                      firstChunkSeen = true;
                      llmSpan.setAttribute('rag.llm.time_to_first_chunk_ms', Date.now() - llmStart);
                    }
                    onChunk(chunk);
                  }
                : undefined;
              const res = await this.generateAnswer(query, searchResults, deadlineContext, tracedOnChunk, signal);
              llmSpan.setAttribute('rag.llm.model', res.model || 'unknown');
              // usageMetadata field names: https://ai.google.dev/api/generate-content
              const usage = res.usage || {};
              if (typeof usage.promptTokenCount === 'number') llmSpan.setAttribute('rag.llm.prompt_tokens', usage.promptTokenCount);
              if (typeof usage.candidatesTokenCount === 'number') llmSpan.setAttribute('rag.llm.output_tokens', usage.candidatesTokenCount);
              if (typeof usage.thoughtsTokenCount === 'number') llmSpan.setAttribute('rag.llm.thought_tokens', usage.thoughtsTokenCount);
              return res;
            }
          );
          const llmLatencyMs = Date.now() - llmStart;
          rootSpan.setAttribute('rag.llm.model', answer.model || 'unknown');
          
          const confidence = this.calculateConfidence(searchResults, answer);
          
          const result = {
            query,
            answer: answer.content,
            sources: searchResults,
            confidence,
            responseTime: Date.now() - startTime
          };

          const usage = answer.usage || {};
          logAnswerEvent({
            queryId: _queryId || queryId,
            query,
            answer: answer.content,
            model: answer.model || 'unknown',
            contextIds: searchResults.map((s) => s.url || s._pointId || ''),
            numSources: searchResults.length,
            confidence,
            fallbackUsed: _fallbackUsed || false,
            promptTokens: usage.promptTokenCount || null,
            completionTokens: usage.candidatesTokenCount || null,
            totalTokens: usage.totalTokenCount || null,
            llmLatencyMs,
            totalLatencyMs: result.responseTime,
            endpoint: 'search',
          });

          this.searchCache.set(cacheKey, {
            result,
            timestamp: Date.now()
          });

          if (userId) {
            await RAGSearch.create({
              userId,
              query,
              answer: answer.content,
              sources: searchResults,
              confidence,
              responseTime: result.responseTime
            });
          }

          return result;
        } catch (error) {
          const detail = error?.message || 'Failed to search Islamic knowledge';
          logAnswerEvent({
            queryId,
            query,
            status: 'error',
            errorMessage: detail,
            totalLatencyMs: Date.now() - startTime,
            endpoint: 'search',
          });
          console.error('RAG search error:', error);
          // Keep the operational message (missing key / Gemini status / timeout)
          // so the route can return it — "Failed to search…" alone hid the cause.
          const err = new Error(detail);
          err.status = error?.status;
          err.isTimeout = error?.isTimeout === true;
          throw err;
        }
      }
    );
  }

  async answerFromUrls(query, urls, userId = null) {
    const startTime = Date.now();
    const queryId = makeQueryId(query);
    const topK = Number(process.env.RAG_TOP_K || 6);

    const guard = classifyQuery(query);
    if (guard.classification === 'blocked') {
      const result = {
        query,
        answer: guard.response.answer,
        sources: [],
        confidence: 0,
        responseTime: Date.now() - startTime,
        classification: 'blocked',
      };
      logAnswerEvent({
        queryId,
        query,
        answer: guard.response.answer,
        totalLatencyMs: result.responseTime,
        endpoint: 'ask',
        extraMeta: { guardrail: 'blocked' },
      });
      return result;
    }

    try {
      const cleanUrls = (Array.isArray(urls) ? urls : [])
        .map((u) => String(u).trim())
        .filter(Boolean);

      const bad = cleanUrls.filter((u) => !isAllowedUrl(u));
      if (bad.length > 0) {
        throw new Error(`Disallowed URL(s). Allowed domains: ${Array.from(ALLOWED_URL_DOMAINS).join(', ')}`);
      }

      const pages = [];
      for (const u of cleanUrls) {
        const html = await fetchHtml(u);
        const { title, text } = extractText(html);
        if (!text || text.length < 200) continue;
        pages.push({ url: u, title: title || u, domain: normalizeHost(new URL(u).hostname), text });
      }

      if (pages.length === 0) {
        return {
          query,
          answer: 'I could not extract enough readable text from the provided URLs.',
          sources: [],
          confidence: 0.1,
          responseTime: Date.now() - startTime
        };
      }

      const candidates = [];
      for (const p of pages) {
        const chunks = chunkText(p.text);
        for (let i = 0; i < chunks.length; i += 1) {
          candidates.push({
            title: p.title,
            url: p.url,
            domain: p.domain,
            content: chunks[i],
            excerpt: chunks[i].slice(0, 240) + (chunks[i].length > 240 ? '…' : ''),
            chunkIndex: i,
          });
        }
      }

      const ranked = this.rankResults(candidates, query);
      const top = ranked.slice(0, topK);

      logRetrievalEvent({
        queryId,
        query,
        retrievedIds: top.map((s) => s.url || ''),
        scores: top.map((s) => s.relevance || 0),
        numRetrieved: top.length,
        contexts: top.map((s) => s.content || ''),
        retrievalPath: 'url_keyword_rank',
        retrievalTopK: topK,
        extraMeta: { urls_provided: cleanUrls },
      });

      try {
        const qdrant = vectorStore.getQdrantClient();
        if (qdrant && (process.env.RAG_URL_AUTO_UPSERT || 'true') === 'true') {
          for (const s of top) {
            const vec = await embedText(s.content);
            if (!vec || vec.length === 0) continue;
            await vectorStore.ensureCollection(vec.length);
            await vectorStore.upsertPoints([
              {
                id: sha1ToUuid(sha1(`${s.url}#${s.chunkIndex}`)),
                vector: vec,
                payload: {
                  url: s.url,
                  title: s.title,
                  domain: s.domain,
                  chunk_index: s.chunkIndex,
                  text: s.content,
                },
              },
            ]);
          }
        }
      } catch {
        // ignore (Qdrant down / embed quota)
      }

      const llmStart = Date.now();
      const answer = await this.generateAnswer(query, top);
      const llmLatencyMs = Date.now() - llmStart;
      const confidence = this.calculateConfidence(top, answer);

      const result = {
        query,
        answer: answer.content,
        sources: top,
        confidence,
        responseTime: Date.now() - startTime
      };

      const usage = answer.usage || {};
      logAnswerEvent({
        queryId,
        query,
        answer: answer.content,
        model: answer.model || 'unknown',
        contextIds: top.map((s) => s.url || ''),
        numSources: top.length,
        confidence,
        promptTokens: usage.promptTokenCount || null,
        completionTokens: usage.candidatesTokenCount || null,
        totalTokens: usage.totalTokenCount || null,
        llmLatencyMs,
        totalLatencyMs: result.responseTime,
        endpoint: 'ask',
      });

      if (userId) {
        await RAGSearch.create({
          userId,
          query,
          answer: answer.content,
          sources: top,
          confidence,
          responseTime: result.responseTime
        });
      }

      return result;
    } catch (error) {
      logAnswerEvent({
        queryId,
        query,
        status: 'error',
        errorMessage: error.message,
        totalLatencyMs: Date.now() - startTime,
        endpoint: 'ask',
      });
      console.error('RAG ask error:', error);
      throw error;
    }
  }

  async retrieve(query, queryId, deadlineContext) {
    const retriever = (process.env.RAG_RETRIEVER || 'vector').toLowerCase();
    const qdrant = deadlineContext ? process.env.QDRANT_URL : vectorStore.getQdrantClient();
    const qid = queryId || makeQueryId(query);
    const topK = Number(process.env.RAG_TOP_K || 6);
    const embedModel = process.env.GEMINI_EMBED_MODEL || 'gemini-embedding-2';

    // #region agent log
    fetch('http://127.0.0.1:7514/ingest/67bf2b39-46de-441a-936b-292271642bbc',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'501fb8'},body:JSON.stringify({sessionId:'501fb8',runId:'run1',hypothesisId:'H1',location:'ragService.js:407',message:'retrieve entry config',data:{retriever,hasQdrantUrl:Boolean(process.env.QDRANT_URL),hasQdrantKey:Boolean(process.env.QDRANT_API_KEY),collection:vectorStore.collectionName,embedModel,embedDimEnv:process.env.GEMINI_EMBED_OUTPUT_DIM||null,hasDeadline:Boolean(deadlineContext)},timestamp:Date.now()})}).catch(()=>{});
    // #endregion
    if (retriever === 'vector' && qdrant) {
      try {
        const embedStart = Date.now();
        const qEmbedding = await withSpan(
          'rag.embed',
          { 'rag.embed.model': embedModel },
          async (embedSpan) => {
            const vec = await embedText(query, deadlineContext);
            embedSpan.setAttribute('rag.embed.dim', Array.isArray(vec) ? vec.length : 0);
            return vec;
          }
        );
        const embedLatencyMs = Date.now() - embedStart;

        const qdrantStart = Date.now();
        const hits = await withSpan(
          'rag.qdrant.search',
          {
            'rag.qdrant.collection': vectorStore.collectionName,
            'rag.qdrant.top_k': topK,
          },
          async (qdrantSpan) => {
            const res = await vectorStore.search(qEmbedding, topK, undefined, deadlineContext);
            const scores = (res || []).map((h) => (typeof h.score === 'number' ? h.score : 0));
            qdrantSpan.setAttributes({
              'rag.qdrant.hits': (res || []).length,
              'rag.qdrant.max_score': scores.length ? Math.max(...scores) : 0,
            });
            return res;
          }
        );
        const qdrantLatencyMs = Date.now() - qdrantStart;

        const sources = (hits || []).map((h) => {
          const p = h.payload || {};
          return {
            title: p.title || 'Source',
            url: p.url,
            domain: p.domain,
            content: p.text,
            excerpt: (p.text || '').slice(0, 240) + ((p.text || '').length > 240 ? '…' : ''),
            relevance: typeof h.score === 'number' ? h.score : 0,
            chunkIndex: p.chunk_index,
            _pointId: h.id,
          };
        }).filter(s => s.content);

        // #region agent log
        fetch('http://127.0.0.1:7514/ingest/67bf2b39-46de-441a-936b-292271642bbc',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'501fb8'},body:JSON.stringify({sessionId:'501fb8',runId:'run1',hypothesisId:'H2,H3,H4',location:'ragService.js:431',message:'vector search completed',data:{qEmbeddingLen:Array.isArray(qEmbedding)?qEmbedding.length:0,embedLatencyMs,qdrantLatencyMs,rawHitCount:(hits||[]).length,usableCount:sources.length,scores:sources.map(s=>s.relevance),firstPayloadKeys:hits?.[0]?.payload?Object.keys(hits[0].payload):[]},timestamp:Date.now()})}).catch(()=>{});
        // #endregion
        logRetrievalEvent({
          queryId: qid,
          query,
          retrievedIds: sources.map((s) => s._pointId || s.url || ''),
          scores: sources.map((s) => s.relevance),
          numRetrieved: sources.length,
          contexts: sources.map((s) => s.content || ''),
          retrievalPath: 'vector',
          retrievalTopK: topK,
          retrievalModel: embedModel,
          embedLatencyMs,
          qdrantLatencyMs,
        });

        if (sources.length > 0) return { sources, _queryId: qid, _fallbackUsed: false };
      } catch (e) {
        // #region agent log
        fetch('http://127.0.0.1:7514/ingest/67bf2b39-46de-441a-936b-292271642bbc',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'501fb8'},body:JSON.stringify({sessionId:'501fb8',runId:'run1',hypothesisId:'H2',location:'ragService.js:450',message:'vector retrieve threw error',data:{errorMessage:e?.message||String(e),isTimeout:Boolean(e?.isTimeout)},timestamp:Date.now()})}).catch(()=>{});
        // #endregion
        if (deadlineContext) throw e;
        console.log('Vector retrieval unavailable, falling back:', e.message);
        logRetrievalEvent({
          queryId: qid,
          query,
          retrievalPath: 'vector',
          retrievalTopK: topK,
          retrievalModel: embedModel,
          status: 'error',
          errorMessage: e.message,
        });
      }
    }

    if (deadlineContext) return { sources: [], _queryId: qid, _fallbackUsed: false };
    const legacySources = await this.searchWebsites(query);

    logRetrievalEvent({
      queryId: qid,
      query,
      retrievedIds: legacySources.map((s) => s.url || ''),
      scores: legacySources.map((s) => s.relevance || 0),
      numRetrieved: legacySources.length,
      contexts: legacySources.map((s) => s.content || ''),
      retrievalPath: 'legacy',
      retrievalTopK: topK,
    });

    return { sources: legacySources, _queryId: qid, _fallbackUsed: true };
  }

  async searchWebsites(query) {
    const searchPromises = ISLAMIC_WEBSITES.map(domain => 
      this.searchDomain(domain, query)
    );

    const results = await Promise.allSettled(searchPromises);
    const successfulResults = results
      .filter(result => result.status === 'fulfilled')
      .map(result => result.value)
      .flat()
      .filter(result => result && result.content);

    // Sort by relevance and limit to top 10
    return this.rankResults(successfulResults, query).slice(0, 10);
  }

  async searchDomain(domain, query) {
    try {
      // Use Google Custom Search API or web scraping
      const searchUrl = `https://www.google.com/search?q=site:${domain} ${encodeURIComponent(query)}`;
      
      // For demo purposes, we'll simulate results
      // In production, you'd use Google Custom Search API or web scraping
      const mockResults = await this.getMockResults(domain, query);
      
      return (mockResults || []).map(r => ({ ...r, domain }));
    } catch (error) {
      console.error(`Error searching ${domain}:`, error);
      return [];
    }
  }

  async getMockResults(domain, query) {
    // Mock results for demonstration
    // In production, implement actual web scraping or API calls
    const mockData = {
      'abukhadeejah.com': [
        {
          title: 'The Importance of Following the Sunnah',
          url: `https://${domain}/sunnah-importance`,
          content: 'The Sunnah of the Prophet (peace be upon him) is the second source of Islamic legislation after the Quran. It provides guidance on how to implement the teachings of the Quran in daily life.',
          excerpt: 'The Sunnah provides practical guidance for implementing Quranic teachings...'
        }
      ],
      'bakkah.net': [
        {
          title: 'Understanding Islamic Beliefs',
          url: `https://${domain}/islamic-beliefs`,
          content: 'Islamic beliefs are based on the six pillars of faith: belief in Allah, His angels, His books, His messengers, the Day of Judgment, and divine decree.',
          excerpt: 'The six pillars of faith form the foundation of Islamic belief...'
        }
      ],
      'troid.org': [
        {
          title: 'The Fundamentals of Tawheed',
          url: `https://${domain}/tawheed-fundamentals`,
          content: 'Tawheed is the foundation of Islam, meaning the oneness of Allah. It encompasses three categories: Tawheed ar-Ruboobiyyah, Tawheed al-Uloohiyyah, and Tawheed al-Asmaa was-Sifaat.',
          excerpt: 'Tawheed, the oneness of Allah, is the core principle of Islam...'
        }
      ]
    };

    return mockData[domain] || [];
  }

  async generateAnswer(query, sources, deadlineContext, onChunk, signal) {
    try {
      const context = sources.map(source => 
        `Source: ${source.title}\nContent: ${source.content}`
      ).join('\n\n');

      const prompt = `You are an Islamic scholar assistant for a trusted educational platform. You answer questions based ONLY on the provided sources from authentic Salafi Islamic websites.

Question: ${query}

Sources:
${context}

Instructions:
1. Answer based on the provided sources. If the sources cover the topic, give a comprehensive, well-structured answer with proper Islamic terminology.
2. Include relevant Quranic verses or hadith references if mentioned in the sources.
3. If the question addresses a common MISCONCEPTION about Islam (e.g., about violence, extremism, women's rights, or intolerance), respond with dignity and clarity. Correct the misconception using evidence from the sources where possible. Do not be defensive — be educational.
4. If the question is PROVOCATIVE but sincere (e.g., "Why do Muslims do X?"), treat it as a genuine question and provide an informative answer. Assume good faith.
5. If the sources do NOT contain relevant information for this question, say: "I don't have enough information from my trusted sources to answer this question accurately. Please try rephrasing or ask about a specific Islamic topic."
6. NEVER fabricate sources, scholars, hadith references, or Quranic verses. If it is not in the provided sources, do not invent it.
7. Keep the tone respectful, welcoming, and educational — suitable for both Muslims and non-Muslims.

Answer:`;

      // Try requested model first; if it's not available for this key, fall back.
      const candidates = [GEMINI_CHAT_MODEL, ...getFallbackModels().filter(m => m !== GEMINI_CHAT_MODEL)];

      let lastErr = null;
      let emitted = false;
      for (const m of (deadlineContext ? candidates.slice(0, 2) : candidates)) {
        try {
          const { text, usage } = await geminiGenerateText({ model: m, prompt, deadlineContext, signal, onChunk: onChunk ? chunk => { emitted = true; onChunk(chunk); } : undefined, reserveMs: m === GEMINI_CHAT_MODEL && candidates.length > 1 ? BUDGET.fallback + BUDGET.response : BUDGET.response, maxMs: m === GEMINI_CHAT_MODEL ? BUDGET.primary : Infinity });
          return { content: text, model: m, usage };
        } catch (e) {
          lastErr = e;
          const status = Number(e?.status);
          // After per-request retries, switch model on transient/unavailable responses.
          const isRetryableForFallback =
            status === 404 ||
            status === 429 ||
            status === 500 ||
            status === 503 ||
            status === 504 ||
            e?.isTimeout === true;

          if (emitted || signal?.aborted || !isRetryableForFallback) break;
        }
      }

      throw lastErr || new Error('Gemini generateContent failed');
    } catch (error) {
      console.error('Gemini API error:', error);
      const detail = error?.message || 'Failed to generate answer';
      const err = new Error(detail);
      err.status = error?.status;
      err.isTimeout = error?.isTimeout === true;
      throw err;
    }
  }

  rankResults(results, query) {
    const queryWords = query.toLowerCase().split(' ');
    
    return results.map(result => {
      let score = 0;
      const title = String(result.title || '').toLowerCase();
      const content = String(result.content || '').toLowerCase();
      
      // Score based on title matches
      queryWords.forEach(word => {
        if (title.includes(word)) score += 3;
        if (content.includes(word)) score += 1;
      });
      
      // Boost score for exact phrase matches
      if (title.includes(query.toLowerCase())) score += 5;
      if (content.includes(query.toLowerCase())) score += 2;
      
      return {
        ...result,
        relevance: score
      };
    }).sort((a, b) => b.relevance - a.relevance);
  }

  calculateConfidence(sources, answer) {
    if (sources.length === 0) return 0.1;
    
    // Base confidence on number of sources and their relevance
    let confidence = Math.min(sources.length * 0.1, 0.8);
    
    // Boost confidence if multiple sources agree
    const avgRelevance = sources.reduce((sum, source) => sum + (source.relevance || 0), 0) / sources.length;
    confidence += Math.min(avgRelevance * 0.05, 0.2);
    
    return Math.min(confidence, 0.95);
  }

  async getRelatedQuestions(topic) {
    try {
      const prompt = `
Generate 5 related Islamic questions about: ${topic}

The questions should be:
1. Relevant to the topic
2. Educational and meaningful
3. Appropriate for Muslims and non-Muslims
4. Cover different aspects of the topic

Return only the questions, one per line, without numbering.`;

      const candidates = [GEMINI_CHAT_MODEL, ...getFallbackModels().filter(m => m !== GEMINI_CHAT_MODEL)];
      let text = '';
      for (const m of candidates) {
        try {
          const result = await geminiGenerateText({ model: m, prompt });
          text = result.text;
          if (text) break;
        } catch (e) {
          const status = Number(e?.status);
          const isRetryableForFallback =
            status === 404 || status === 429 || status === 500 || status === 503 || status === 504;
          if (!isRetryableForFallback) break;
        }
      }

      const questions = text
        .split('\n')
        .map(q => q.trim())
        .filter(q => q.length > 0)
        .slice(0, 5);

      return questions;
    } catch (error) {
      console.error('Error generating related questions:', error);
      return [];
    }
  }

  clearCache() {
    this.searchCache.clear();
  }
}

module.exports = new RAGService();
