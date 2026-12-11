process.env.RAG_SEARCH_RATE_LIMIT_MAX = '2';
process.env.RAG_SEARCH_RATE_LIMIT_WINDOW_MS = '150';

jest.mock('../config/database', () => ({
  sequelize: { sync: jest.fn(), close: jest.fn() },
}));

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, res, next) => next(),
  optionalAuth: (req, res, next) => next(),
}));

const express = require('express');
const request = require('supertest');

jest.mock('../services/ragService', () => ({
  searchIslamicKnowledge: jest.fn().mockResolvedValue({
    query: 'What is Eid al-Fitr?',
    answer: 'Mocked answer',
    sources: [],
    confidence: 0.9,
    responseTime: 5,
  }),
  answerFromUrls: jest.fn().mockResolvedValue({ answer: 'Mocked', sources: [] }),
  getRelatedQuestions: jest.fn().mockResolvedValue(['Question 1']),
}));

const ragService = require('../services/ragService');
const ragRoutes = require('../routes/rag');

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use('/api/rag', ragRoutes);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('RAG searchLimiter', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('allows N requests with standard rate-limit headers, blocks N+1 with 429 + Retry-After, and resets after the window', async () => {
    const ip = '203.0.113.10';
    const body = { query: 'What is Eid al-Fitr?' };

    // Request 1 of 2
    const r1 = await request(app).post('/api/rag/search').set('X-Forwarded-For', ip).send(body);
    expect(r1.status).toBe(200);
    expect(r1.headers['ratelimit-limit']).toBe('2');
    expect(r1.headers['ratelimit-remaining']).toBe('1');
    expect(r1.headers['ratelimit-reset']).toBeDefined();

    // Request 2 of 2 (last allowed)
    const r2 = await request(app).post('/api/rag/search').set('X-Forwarded-For', ip).send(body);
    expect(r2.status).toBe(200);
    expect(r2.headers['ratelimit-remaining']).toBe('0');

    // Request 3 (N + 1 -> blocked before ragService runs)
    const r3 = await request(app).post('/api/rag/search').set('X-Forwarded-For', ip).send(body);
    expect(r3.status).toBe(429);
    expect(r3.headers['ratelimit-remaining']).toBe('0');
    expect(Number(r3.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(typeof r3.body.error).toBe('string');
    expect(r3.body.error.length).toBeGreaterThan(0);
    expect(ragService.searchIslamicKnowledge).toHaveBeenCalledTimes(2);

    // Different IP is unaffected
    const rOther = await request(app)
      .post('/api/rag/search')
      .set('X-Forwarded-For', '203.0.113.11')
      .send(body);
    expect(rOther.status).toBe(200);

    // After the 150ms window expires, original IP is allowed again
    await sleep(200);
    const rAfterReset = await request(app)
      .post('/api/rag/search')
      .set('X-Forwarded-For', ip)
      .send(body);
    expect(rAfterReset.status).toBe(200);
    expect(rAfterReset.headers['ratelimit-remaining']).toBe('1');
  });
});
