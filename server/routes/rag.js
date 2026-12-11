const express = require('express');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
const ragService = require('../services/ragService');
const { authenticateToken, optionalAuth } = require('../middleware/auth');

const { createDeadline } = require('../services/deadline');
const router = express.Router();

// Dedicated per-IP guard for LLM-backed Search (local in-memory store per instance;
// protects against one noisy client, not a shared global Gemini quota cap).
const searchLimiter = rateLimit({
  windowMs: Number(process.env.RAG_SEARCH_RATE_LIMIT_WINDOW_MS || 60_000),
  max: Number(process.env.RAG_SEARCH_RATE_LIMIT_MAX || 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Seems we have a lot of requests. Give it a minute and try again.',
  },
});

// Ops probe: which RAG deps are configured (booleans only — no secrets).
router.get('/ready', (req, res) => {
  res.json({
    ok: Boolean(process.env.GEMINI_API_KEY),
    geminiKey: Boolean(process.env.GEMINI_API_KEY),
    qdrantUrl: Boolean(process.env.QDRANT_URL),
    qdrantKey: Boolean(process.env.QDRANT_API_KEY),
    retriever: process.env.RAG_RETRIEVER || 'vector',
    chatModel: process.env.GEMINI_CHAT_MODEL || 'gemini-3.5-flash-lite',
    embedModel: process.env.GEMINI_EMBED_MODEL || 'gemini-embedding-2',
    thinkingLevel: process.env.GEMINI_THINKING_LEVEL || 'LOW',
  });
});

// Ask using user-provided URLs (no manual ingestion required)
router.post('/ask', [
  searchLimiter,
  body('query').trim().isLength({ min: 3, max: 500 }).withMessage('Query must be between 3 and 500 characters'),
  body('urls').isArray({ min: 1, max: 10 }).withMessage('urls must be an array of 1 to 10 URLs'),
  body('urls.*').isString().trim().isLength({ min: 8, max: 2048 }).withMessage('Invalid URL'),
  optionalAuth
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        message: 'Validation failed',
        errors: errors.array()
      });
    }

    const { query, urls } = req.body;
    const userId = req.user?.id || null;

    const result = await ragService.answerFromUrls(query, urls, userId);

    res.json({
      success: true,
      data: result
    });
  } catch (error) {
    console.error('RAG ask error:', error);
    res.status(500).json({
      message: 'Failed to answer from provided URLs',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Search Islamic knowledge
router.post('/search', [
  searchLimiter,
  body('query').trim().isLength({ min: 3, max: 500 }).withMessage('Query must be between 3 and 500 characters'),
  optionalAuth
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ 
        message: 'Validation failed', 
        errors: errors.array() 
      });
    }

    const { query } = req.body;
    const userId = req.user?.id;

    if (req.get('accept')?.includes('text/event-stream')) {
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      res.on('close', disconnect);
      const send = (event, data) => {
        if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      // "no-transform" also stops the compression middleware from buffering this response.
      // https://github.com/expressjs/compression#server-sent-events
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
      // Send headers now so the client's fetch() resolves before the first token exists.
      res.flushHeaders();
      try {
        const result = await ragService.searchIslamicKnowledge(query, userId, createDeadline(), chunk => send('chunk', { text: chunk }), controller.signal);
        send('done', { success: true, data: result });
      } catch (error) {
        if (!controller.signal.aborted) send('error', { message: error.message, isTimeout: !!error.isTimeout });
      } finally {
        res.removeListener('close', disconnect);
        res.end();
      }
      return;
    }
    const result = await ragService.searchIslamicKnowledge(query, userId, createDeadline());
    
    res.json({
      success: true,
      data: result
    });
  } catch (error) {
    console.error('RAG search error:', error);
    res.status(error.isTimeout ? 504 : 500).json({
      message: 'Failed to search Islamic knowledge',
      // Safe operational detail (missing key / model / timeout) — no stack/secrets.
      error: error.message || 'unknown',
    });
  }
});

// Get related questions
router.post('/related', [
  searchLimiter,
  body('topic').trim().isLength({ min: 2, max: 200 }).withMessage('Topic must be between 2 and 200 characters')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ 
        message: 'Validation failed', 
        errors: errors.array() 
      });
    }

    const { topic } = req.body;
    const questions = await ragService.getRelatedQuestions(topic);
    
    res.json({
      success: true,
      data: questions
    });
  } catch (error) {
    console.error('Related questions error:', error);
    res.status(500).json({ 
      message: 'Failed to get related questions',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Get search history (authenticated users only)
router.get('/history', authenticateToken, async (req, res) => {
  try {
    const { RAGSearch } = require('../models');
    const userId = req.user.id;
    
    const searches = await RAGSearch.findAll({
      where: { userId },
      order: [['createdAt', 'DESC']],
      limit: 20,
      attributes: ['id', 'query', 'confidence', 'responseTime', 'createdAt']
    });
    
    res.json({
      success: true,
      data: searches
    });
  } catch (error) {
    console.error('Search history error:', error);
    res.status(500).json({ 
      message: 'Failed to get search history',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Clear search cache (admin only)
router.delete('/cache', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Admin access required' });
    }

    ragService.clearCache();
    
    res.json({
      success: true,
      message: 'Cache cleared successfully'
    });
  } catch (error) {
    console.error('Clear cache error:', error);
    res.status(500).json({ 
      message: 'Failed to clear cache',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Get RAG statistics (admin only)
router.get('/stats', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Admin access required' });
    }

    const { RAGSearch, User } = require('../models');
    
    const totalSearches = await RAGSearch.count();
    const uniqueUsers = await RAGSearch.count({
      distinct: true,
      col: 'userId'
    });
    const avgResponseTime = await RAGSearch.findOne({
      attributes: [
        [sequelize.fn('AVG', sequelize.col('responseTime')), 'avgResponseTime']
      ]
    });
    
    const recentSearches = await RAGSearch.findAll({
      order: [['createdAt', 'DESC']],
      limit: 10,
      include: [{
        model: User,
        attributes: ['name', 'email']
      }]
    });
    
    res.json({
      success: true,
      data: {
        totalSearches,
        uniqueUsers,
        avgResponseTime: avgResponseTime?.dataValues?.avgResponseTime || 0,
        recentSearches
      }
    });
  } catch (error) {
    console.error('RAG stats error:', error);
    res.status(500).json({ 
      message: 'Failed to get RAG statistics',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

module.exports = router;
