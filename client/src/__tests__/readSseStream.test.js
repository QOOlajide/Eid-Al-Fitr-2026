import { TextEncoder, TextDecoder } from 'util';
import { createSseParser, readSseStream } from '../utils/readSseStream';

// jsdom (the CRA test environment) does not provide these two globals.
global.TextEncoder = TextEncoder;
global.TextDecoder = TextDecoder;

// A fake response body that yields the given Uint8Array chunks, like fetch() would.
function makeBody(chunks) {
  let i = 0;
  return {
    getReader: () => ({
      read: async () => (i < chunks.length
        ? { done: false, value: chunks[i++] }
        : { done: true, value: undefined }),
      releaseLock: jest.fn(),
    }),
  };
}

// Cut one byte array into pieces of `size` bytes (so cuts land mid-frame and mid-character).
function splitBytes(bytes, size) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

// Run a whole string through the parser and return the events.
function parse(text) {
  const events = [];
  const parser = createSseParser((e) => events.push(e));
  parser.push(text);
  parser.end();
  return events;
}

// The expected values below come from the worked examples in the HTML Standard:
// https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
describe('createSseParser (HTML Standard, "Interpreting an event stream")', () => {
  test('joins several data lines with LF', () => {
    // Spec: the event's data would contain "YHOO\n+2\n10".
    expect(parse('data: YHOO\ndata: +2\ndata: 10\n\n')).toEqual([
      { event: 'message', data: 'YHOO\n+2\n10' },
    ]);
  });

  test('uses the event field as the type and defaults to "message"', () => {
    expect(parse('event: chunk\ndata: {"text":"hi"}\n\ndata: plain\n\n')).toEqual([
      { event: 'chunk', data: '{"text":"hi"}' },
      { event: 'message', data: 'plain' },
    ]);
  });

  test('ignores comments and fields it does not use; keeps one leading space only', () => {
    // Spec example: a comment block fires nothing; "data:second event" has no space to remove;
    // "data:  third event" keeps one leading space after the single space is removed.
    const stream = ': test stream\n\ndata: first event\nid: 1\n\ndata:second event\nid\n\ndata:  third event\n\n';
    expect(parse(stream)).toEqual([
      { event: 'message', data: 'first event' },
      { event: 'message', data: 'second event' },
      { event: 'message', data: ' third event' },
    ]);
  });

  test('treats a line with no colon as a field name with an empty value', () => {
    // Spec example "data / data / data / data:": the first block fires an empty
    // string, the middle one a single newline, and the last block (no blank line) is discarded.
    expect(parse('data\n\ndata\ndata\n\ndata:')).toEqual([
      { event: 'message', data: '' },
      { event: 'message', data: '\n' },
    ]);
  });

  test('"data:test" and "data: test" fire identical events', () => {
    const events = parse('data:test\n\ndata: test\n\n');
    expect(events[0]).toEqual(events[1]);
  });

  test('does not dispatch an event that has no data', () => {
    expect(parse('event: ping\n\n')).toEqual([]);
  });

  test('discards an event that ends before its blank line', () => {
    expect(parse('event: done\ndata: {"success":true}')).toEqual([]);
  });

  test('accepts CRLF, LF and lone CR as line endings', () => {
    expect(parse('data: a\r\n\r\ndata: b\n\ndata: c\r\r')).toEqual([
      { event: 'message', data: 'a' },
      { event: 'message', data: 'b' },
      { event: 'message', data: 'c' },
    ]);
  });

  test('handles a CRLF split across two pushes as one line ending', () => {
    const events = [];
    const parser = createSseParser((e) => events.push(e));
    parser.push('data: a\r');
    parser.push('\n\r');
    parser.push('\n');
    parser.end();
    expect(events).toEqual([{ event: 'message', data: 'a' }]);
  });
});

describe('readSseStream', () => {
  const payload =
    'event: chunk\ndata: {"text":"héllo"}\n\n' +
    'event: chunk\ndata: {"text":" world"}\n\n' +
    'event: done\ndata: {"success":true}\n\n';

  test('emits whole events even when chunks cut frames and multi-byte characters in half', async () => {
    const bytes = new TextEncoder().encode(payload);
    const events = [];

    // 5-byte chunks guarantee that cuts fall inside frames and inside "é" (2 bytes).
    await readSseStream(makeBody(splitBytes(bytes, 5)), (e) => events.push(e));

    expect(events.map((e) => e.event)).toEqual(['chunk', 'chunk', 'done']);
    expect(JSON.parse(events[0].data).text).toBe('héllo');
    expect(JSON.parse(events[1].data).text).toBe(' world');
  });

  test('gives the same events for any chunk size', async () => {
    const bytes = new TextEncoder().encode(payload);
    const expected = [];
    await readSseStream(makeBody([bytes]), (e) => expected.push(e));

    for (let size = 1; size <= 12; size++) {
      const events = [];
      await readSseStream(makeBody(splitBytes(bytes, size)), (e) => events.push(e));
      expect(events).toEqual(expected);
    }
  });

  test('releases the reader lock when finished', async () => {
    const releaseLock = jest.fn();
    const body = {
      getReader: () => ({ read: async () => ({ done: true }), releaseLock }),
    };

    await readSseStream(body, () => {});

    expect(releaseLock).toHaveBeenCalledTimes(1);
  });
});
