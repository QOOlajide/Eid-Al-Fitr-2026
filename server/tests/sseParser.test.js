const { createSseParser } = require('../services/sseParser');

function parse(text) {
  const events = [];
  const parser = createSseParser((e) => events.push(e));
  parser.push(text);
  parser.end();
  return events;
}

// Expected values come from the worked examples in the HTML Standard:
// https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
describe('createSseParser (HTML Standard, "Interpreting an event stream")', () => {
  test('joins several data lines with LF', () => {
    expect(parse('data: YHOO\ndata: +2\ndata: 10\n\n')).toEqual([
      { event: 'message', data: 'YHOO\n+2\n10' },
    ]);
  });

  test('ignores comments and unused fields; removes exactly one leading space', () => {
    const stream = ': test stream\n\ndata: first event\nid: 1\n\ndata:second event\nid\n\ndata:  third event\n\n';
    expect(parse(stream)).toEqual([
      { event: 'message', data: 'first event' },
      { event: 'message', data: 'second event' },
      { event: 'message', data: ' third event' },
    ]);
  });

  test('a line with no colon is a field name with an empty value', () => {
    expect(parse('data\n\ndata\ndata\n\ndata:')).toEqual([
      { event: 'message', data: '' },
      { event: 'message', data: '\n' },
    ]);
  });

  test('discards an event that ends before its blank line', () => {
    expect(parse('data: {"a":1}')).toEqual([]);
  });

  test('accepts CRLF, LF and lone CR; a CRLF split across pushes is one line ending', () => {
    expect(parse('data: a\r\n\r\ndata: b\n\ndata: c\r\r').map((e) => e.data)).toEqual(['a', 'b', 'c']);

    const events = [];
    const parser = createSseParser((e) => events.push(e));
    ['data: a\r', '\n\r', '\n'].forEach((piece) => parser.push(piece));
    parser.end();
    expect(events).toEqual([{ event: 'message', data: 'a' }]);
  });
});
