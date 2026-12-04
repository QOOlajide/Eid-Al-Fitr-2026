import React, { createContext, useContext, useState } from 'react';
import axios from 'axios';
import { readSseStream } from '../utils/readSseStream';

const RAGContext = createContext();

export const useRAG = () => {
  const context = useContext(RAGContext);
  if (!context) {
    throw new Error('useRAG must be used within a RAGProvider');
  }
  return context;
};

export const RAGProvider = ({ children }) => {
  const [loading, setLoading] = useState(false);
  const [searchHistory, setSearchHistory] = useState([]);
  // Text of the answer so far while a search is streaming (empty otherwise).
  const [streamingAnswer, setStreamingAnswer] = useState('');

  const addToHistory = (query, result) => {
    setSearchHistory(prev => [
      { query, result, timestamp: new Date() },
      ...prev.slice(0, 9) // Keep only last 10 searches
    ]);
  };

  // POST /api/rag/search with `Accept: text/event-stream`. The server replies with
  // events: `chunk` ({ text }), then `done` ({ success, data }) or `error` ({ message }).
  // fetch() is used instead of axios because axios in the browser does not expose the
  // response body as a stream.
  const searchIslamicKnowledge = async (query) => {
    setLoading(true);
    setStreamingAnswer('');
    try {
      // Same base URL and auth header that axios uses elsewhere in the app.
      const base = (axios.defaults.baseURL || '').replace(/\/$/, '');
      const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
      const auth = axios.defaults.headers?.common?.Authorization;
      if (auth) headers.Authorization = auth;

      const response = await fetch(`${base}/api/rag/search`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query }),
      });

      // Validation (400), rate limit (429) and similar failures are ordinary HTTP
      // responses, not streams. Keep the status and body so failures are diagnosable.
      // (server/routes/rag.js puts the real cause in `error`, not `message`.)
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* body was not JSON */ }
        return {
          success: false,
          error: parsed?.error || parsed?.message || text.slice(0, 200) || `Search failed (${response.status})`,
          status: response.status,
        };
      }

      // Older server deployments reply with plain JSON instead of a stream.
      if (!(response.headers.get('content-type') || '').includes('text/event-stream')) {
        const body = await response.json();
        addToHistory(query, body?.data);
        return { success: true, data: body?.data };
      }

      let result = null;
      let streamError = null;
      await readSseStream(response.body, ({ event, data }) => {
        const payload = JSON.parse(data);
        if (event === 'chunk') setStreamingAnswer(prev => prev + payload.text);
        else if (event === 'done') result = payload.data;
        else if (event === 'error') streamError = payload.message || 'Search failed';
      });

      if (streamError) return { success: false, error: streamError };
      // The connection closed without `done` or `error` (for example, the function was cut off).
      if (!result) return { success: false, error: 'The answer stream ended before it completed' };

      addToHistory(query, result);
      return { success: true, data: result };
    } catch (error) {
      console.error('RAG search error:', error);
      return { success: false, error: error.message || 'Search failed' };
    } finally {
      setLoading(false);
    }
  };

  const askFromUrls = async (query, urls) => {
    setLoading(true);
    try {
      const response = await axios.post('/api/rag/ask', { query, urls });
      const result = response.data?.data;

      setSearchHistory(prev => [
        { query, result, timestamp: new Date() },
        ...prev.slice(0, 9)
      ]);

      return { success: true, data: result };
    } catch (error) {
      console.error('RAG ask-from-urls error:', error);
      return {
        success: false,
        error: error.response?.data?.message || 'Ask failed'
      };
    } finally {
      setLoading(false);
    }
  };

  const getRelatedQuestions = async (topic) => {
    try {
      const response = await axios.post('/api/rag/related', { topic });
      return { success: true, data: response.data?.data || [] };
    } catch (error) {
      console.error('Related questions error:', error);
      return { 
        success: false, 
        error: error.response?.data?.message || 'Failed to get related questions' 
      };
    }
  };

  const clearHistory = () => {
    setSearchHistory([]);
  };

  const value = {
    loading,
    searchHistory,
    streamingAnswer,
    searchIslamicKnowledge,
    askFromUrls,
    getRelatedQuestions,
    clearHistory
  };

  return (
    <RAGContext.Provider value={value}>
      {children}
    </RAGContext.Provider>
  );
};
