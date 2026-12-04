// Text -> Server-Sent Events, following the "Interpreting an event stream" steps of the
// HTML Standard:
// https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
//
// Gemini's `:streamGenerateContent?alt=sse` responds in this format. (The browser copy of
// this parser lives in client/src/utils/readSseStream.js; the two packages share no code.)

function createSseParser(onEvent) {
  let buffer = ''; // text of the current, not yet terminated, line
  let data = ''; // spec: "data buffer"
  let eventType = ''; // spec: "event type buffer"

  // Spec: with an empty data buffer, reset both buffers and dispatch nothing. Otherwise
  // remove the final LF and dispatch, with type "message" unless an event type was set.
  function dispatch() {
    if (data !== '') {
      if (data.endsWith('\n')) data = data.slice(0, -1);
      const event = { event: eventType || 'message', data };
      data = '';
      eventType = '';
      onEvent(event);
      return;
    }
    data = '';
    eventType = '';
  }

  function processLine(line) {
    if (line === '') return dispatch();
    if (line.startsWith(':')) return; // comment

    let field = line;
    let value = '';
    const colon = line.indexOf(':');
    if (colon !== -1) {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1); // remove ONE leading space
    }

    if (field === 'event') eventType = value;
    else if (field === 'data') data += value + '\n';
    // id, retry and unknown fields are ignored: we never reconnect.
  }

  return {
    // Feed decoded text; it may start or end anywhere, even between a CR and its LF.
    push(text) {
      buffer += text;
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch !== '\n' && ch !== '\r') continue;
        if (ch === '\r' && i === buffer.length - 1) break; // maybe the first half of CRLF
        processLine(buffer.slice(start, i));
        if (ch === '\r' && buffer[i + 1] === '\n') i++;
        start = i + 1;
      }
      buffer = buffer.slice(start);
    },

    // Spec: "If the file ends in the middle of an event, before the final empty line,
    // the incomplete event is not dispatched."
    end() {
      if (buffer.endsWith('\r')) processLine(buffer.slice(0, -1));
      buffer = '';
      data = '';
      eventType = '';
    },
  };
}

module.exports = { createSseParser };
