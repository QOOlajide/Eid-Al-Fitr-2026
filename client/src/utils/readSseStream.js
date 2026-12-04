// Reads a Server-Sent Events body (the `response.body` of a fetch()) and calls
// onEvent({ event, data }) once per complete event.
//
// Two layers:
//   1. readSseStream  - ReadableStream.getReader() + TextDecoder: bytes -> text.
//      https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream/getReader
//   2. createSseParser - text -> events, following the "Interpreting an event stream"
//      steps of the HTML Standard.
//      https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation

export function createSseParser(onEvent) {
  let buffer = ''; // text of the current, not yet terminated, line
  let data = ''; // spec: "data buffer"
  let eventType = ''; // spec: "event type buffer"

  // Spec: "If the data buffer is an empty string, set the data buffer and the event
  // type buffer to the empty string and return." Otherwise remove the final LF and
  // dispatch, with type "message" unless an event type was set.
  function dispatch() {
    if (data !== '') {
      if (data.endsWith('\n')) data = data.slice(0, -1);
      onEvent({ event: eventType || 'message', data });
    }
    data = '';
    eventType = '';
  }

  function processLine(line) {
    if (line === '') return dispatch(); // blank line ends the event
    if (line.startsWith(':')) return; // comment, ignored

    let field = line;
    let value = '';
    const colon = line.indexOf(':');
    if (colon !== -1) {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1); // remove ONE leading space
    }

    // Field names are compared literally; unknown fields (id, retry, ...) are ignored.
    if (field === 'event') eventType = value;
    else if (field === 'data') data += value + '\n';
  }

  return {
    // Feed decoded text; it may start or end anywhere, even between a CR and its LF.
    push(text) {
      buffer += text;
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch !== '\n' && ch !== '\r') continue;
        // A CR at the very end might be the first half of CRLF: wait for more text.
        if (ch === '\r' && i === buffer.length - 1) break;
        processLine(buffer.slice(start, i));
        if (ch === '\r' && buffer[i + 1] === '\n') i++; // CRLF is one line ending
        start = i + 1;
      }
      buffer = buffer.slice(start);
    },

    // Call once when the stream is finished. Spec: "If the file ends in the middle of
    // an event, before the final empty line, the incomplete event is not dispatched."
    // The only thing left to resolve is a trailing lone CR, which is a complete line ending.
    end() {
      if (buffer.endsWith('\r')) processLine(buffer.slice(0, -1));
      buffer = '';
      data = '';
      eventType = '';
    },
  };
}

export async function readSseStream(body, onEvent) {
  const reader = body.getReader();
  // TextDecoder is a UTF-8 decoder that, by default, strips one leading BOM (spec requires both).
  const decoder = new TextDecoder();
  const parser = createSseParser(onEvent);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      // { stream: true } keeps a multi-byte character that was split across two
      // chunks from being decoded as garbage.
      parser.push(decoder.decode(value, { stream: true }));
    }

    parser.push(decoder.decode()); // flush any bytes the decoder is still holding
    parser.end();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // releaseLock can throw if a read is still pending after an error; nothing to recover.
    }
  }
}
