const { geminiGenerateText, geminiEmbedText } = require('../services/geminiRestClient');

const TEST_KEY = 'TEST_KEY_a+b/c';

describe('geminiRestClient API key handling', () => {
  let originalFetch;
  let originalKey;
  let calls;

  beforeEach(() => {
    originalFetch = global.fetch;
    originalKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = TEST_KEY;
    process.env.GEMINI_MAX_RETRIES = '0';
    calls = [];
    global.fetch = async (url, opts) => {
      calls.push({ url, opts });
      const body = url.includes(':embedContent')
        ? { embedding: { values: [0.1, 0.2] } }
        : { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
      return { ok: true, status: 200, json: async () => body, text: async () => '' };
    };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.GEMINI_API_KEY = originalKey;
    delete process.env.GEMINI_MAX_RETRIES;
    jest.restoreAllMocks();
  });

  test('generateContent sends the key in the x-goog-api-key header, not the URL', async () => {
    await geminiGenerateText({ model: 'gemini-test', prompt: 'hi' });

    const { url, opts } = calls[0];
    expect(url).toMatch(/:generateContent/);
    expect(url).not.toContain('key=');
    expect(url).not.toContain(TEST_KEY);
    expect(opts.headers['x-goog-api-key']).toBe(TEST_KEY);
  });

  test('embedContent sends the key in the x-goog-api-key header, not the URL', async () => {
    await geminiEmbedText({ model: 'embed-test', text: 'hi' });

    const { url, opts } = calls[0];
    expect(url).toMatch(/:embedContent/);
    expect(url).not.toContain('key=');
    expect(url).not.toContain(TEST_KEY);
    expect(opts.headers['x-goog-api-key']).toBe(TEST_KEY);
  });

  test('a failed embed call does not expose the key in the error or console output', async () => {
    global.fetch = async () => ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () => JSON.stringify({
        error: { code: 400, message: 'Invalid request', status: 'INVALID_ARGUMENT' },
      }),
      json: async () => ({}),
    });

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    let caught;
    try {
      await geminiEmbedText({ model: 'embed-test', text: 'hi' });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeDefined();
    expect(caught.message).not.toContain(TEST_KEY);
    expect(JSON.stringify(caught)).not.toContain(TEST_KEY);
    for (const spy of [logSpy, errorSpy, warnSpy]) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(TEST_KEY);
    }
  });
});


describe('geminiRestClient streaming', () => {
  let originalFetch;
  let originalKey;

  beforeEach(() => {
    originalFetch = global.fetch;
    originalKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = TEST_KEY;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  });

  // A fake fetch Response whose body yields the given byte chunks, like a real SSE stream.
  function fakeSseResponse(frames) {
    const encoder = new TextEncoder();
    let i = 0;
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => (i < frames.length
            ? { done: false, value: encoder.encode(frames[i++]) }
            : { done: true, value: undefined }),
          cancel: async () => {},
          releaseLock: () => {},
        }),
      },
    };
  }

  test('uses streamGenerateContent and sends the thinking level, like generateContent does', async () => {
    let captured;
    global.fetch = async (url, opts) => {
      captured = { url, body: JSON.parse(opts.body) };
      return fakeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Hel"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"lo"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3}}\n\n',
      ]);
    };

    const chunks = [];
    const result = await geminiGenerateText({
      model: 'gemini-test',
      prompt: 'hi',
      onChunk: (c) => chunks.push(c),
    });

    expect(captured.url).toMatch(/:streamGenerateContent\?alt=sse$/);
    expect(captured.url).not.toContain(TEST_KEY);
    expect(captured.body.generationConfig.thinkingConfig.thinkingLevel).toBe('LOW');
    expect(chunks).toEqual(['Hel', 'lo']);
    expect(result.text).toBe('Hello');
    expect(result.usage.promptTokenCount).toBe(3);
  });

  test('reassembles CRLF events that arrive split across arbitrary chunks', async () => {
    const stream =
      'data: {"candidates":[{"content":{"parts":[{"text":"Hé"}]}}]}\r\n\r\n' +
      'data: {"candidates":[{"content":{"parts":[{"text":"llo"}]},"finishReason":"STOP"}]}\r\n\r\n';
    const bytes = new TextEncoder().encode(stream);
    // 7-byte pieces cut inside JSON, inside "é" and between CR and LF.
    const pieces = [];
    for (let i = 0; i < bytes.length; i += 7) pieces.push(bytes.slice(i, i + 7));
    let i = 0;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => (i < pieces.length
            ? { done: false, value: pieces[i++] }
            : { done: true, value: undefined }),
          cancel: async () => {},
          releaseLock: () => {},
        }),
      },
    });

    const result = await geminiGenerateText({ model: 'gemini-test', prompt: 'hi', onChunk: () => {} });

    expect(result.text).toBe('Héllo');
  });

  test('rejects a stream cut off before the last event\'s blank line (spec: not dispatched)', async () => {
    global.fetch = async () => fakeSseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"Hi"}]},"finishReason":"STOP"}]}',
    ]);

    await expect(
      geminiGenerateText({ model: 'gemini-test', prompt: 'hi', onChunk: () => {} })
    ).rejects.toThrow(/ended without a complete answer/);
  });
});

describe('local Gemini timeout', () => {
  test('sets isTimeout without inventing an upstream HTTP status', async () => {
    const originalFetch = global.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalTimeout = process.env.GEMINI_TIMEOUT_MS;
    const originalRetries = process.env.GEMINI_MAX_RETRIES;
    try {
      process.env.GEMINI_API_KEY = TEST_KEY;
      process.env.GEMINI_TIMEOUT_MS = '10';
      process.env.GEMINI_MAX_RETRIES = '0';
      global.fetch = (_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
      await expect(geminiGenerateText({ model: 'gemini-test', prompt: 'hi' }))
        .rejects.toMatchObject({ isTimeout: true, message: 'Gemini request timed out after 10ms' });
    } finally {
      global.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalTimeout === undefined) delete process.env.GEMINI_TIMEOUT_MS;
      else process.env.GEMINI_TIMEOUT_MS = originalTimeout;
      if (originalRetries === undefined) delete process.env.GEMINI_MAX_RETRIES;
      else process.env.GEMINI_MAX_RETRIES = originalRetries;
    }
  });
});

describe('Gemini default timeout boundary', () => {
  let originalFetch;
  let originalEnv;

  beforeEach(() => {
    originalFetch = global.fetch;
    originalEnv = { ...process.env };
    process.env.GEMINI_API_KEY = TEST_KEY;
    process.env.GEMINI_MAX_RETRIES = '0';
    delete process.env.GEMINI_TIMEOUT_MS;
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    for (const key of ['GEMINI_API_KEY', 'GEMINI_MAX_RETRIES', 'GEMINI_TIMEOUT_MS']) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    jest.useRealTimers();
  });

  function waitForAbort(signal) {
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(new DOMException('Request aborted', 'AbortError'));
      }, { once: true });
    });
  }

  test('aborts a pending fetch at 8000ms, not 7999ms', async () => {
    let signal;
    global.fetch = jest.fn((_url, options) => {
      signal = options.signal;
      return waitForAbort(signal);
    });
    const request = geminiGenerateText({ model: 'gemini-test', prompt: 'hi' });
    const assertion = expect(request).rejects.toMatchObject({
      isTimeout: true,
      message: 'Gemini request timed out after 8000ms',
    });
    jest.advanceTimersByTime(7999);
    expect(signal.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    await assertion;
  });

  test.each([
    ['generation', () => geminiGenerateText({ model: 'gemini-test', prompt: 'hi' })],
    ['embedding', () => geminiEmbedText({ model: 'embed-test', text: 'hi' })],
  ])('keeps the timeout active after %s headers arrive', async (_label, generate) => {
    let signal;
    const json = jest.fn(() => waitForAbort(signal));
    global.fetch = jest.fn(async (_url, options) => {
      signal = options.signal;
      return { ok: true, status: 200, json };
    });
    const request = generate();
    const assertion = expect(request).rejects.toMatchObject({ isTimeout: true });
    await jest.advanceTimersByTimeAsync(7999);
    expect(json).toHaveBeenCalledTimes(1);
    expect(signal.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    await assertion;
  });

  test('clears the timer after successful response consumption', async () => {
    let signal;
    global.fetch = jest.fn(async (_url, options) => {
      signal = options.signal;
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
      };
    });
    await expect(geminiGenerateText({ model: 'gemini-test', prompt: 'hi' }))
      .resolves.toMatchObject({ text: 'ok' });
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(8000);
    expect(signal.aborted).toBe(false);
  });
});

describe('geminiRestClient 429 retry handling', () => {
  let originalFetch;
  let originalKey;

  beforeEach(() => {
    originalFetch = global.fetch;
    originalKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = TEST_KEY;
    process.env.GEMINI_MAX_RETRIES = '1';
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.GEMINI_API_KEY = originalKey;
    delete process.env.GEMINI_MAX_RETRIES;
  });

  test('retries once on 429 then succeeds on 200', async () => {
    let requestCount = 0;
    global.fetch = async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return { ok: false, status: 429, statusText: 'Too Many Requests', text: async () => '{}' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
      };
    };

    const result = await geminiGenerateText({ model: 'gemini-test', prompt: 'hi' });
    expect(result.text).toBe('ok');
    expect(requestCount).toBe(2);
  });

  test('waits at least retryDelay when 429 includes RetryInfo', async () => {
    let requestCount = 0;
    global.fetch = async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return {
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          text: async () => JSON.stringify({
            error: {
              details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1s' }],
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
      };
    };

    const start = Date.now();
    await geminiGenerateText({ model: 'gemini-test', prompt: 'hi' });
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(1000);
    expect(requestCount).toBe(2);
  });
});
