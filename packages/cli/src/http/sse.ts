/** One Server-Sent Events frame (§3.4 Events: `id: <seq>`, `event: <type>`, `data: <json>`). */
export interface SseFrame {
  id?: string;
  event: string;
  data: string;
}

/**
 * Parse an SSE byte stream into frames (WHATWG EventSource rules: `data` lines are joined with
 * newlines, comment lines start with `:`, a blank line dispatches, a missing `event` is
 * `message`, frames without data are dropped, an unterminated frame at EOF is discarded).
 */
export async function* parseSse(source: AsyncIterable<Uint8Array | string>): AsyncGenerator<SseFrame> {
  const decoder = new TextDecoder();
  let buf = '';
  let id: string | undefined;
  let event = '';
  let data: string[] = [];
  let first = true;

  const dispatch = (): SseFrame | null => {
    const frame = data.length
      ? { ...(id !== undefined ? { id } : {}), event: event || 'message', data: data.join('\n') }
      : null;
    event = '';
    data = [];
    return frame;
  };

  const handleLine = (line: string): SseFrame | null => {
    if (line === '') return dispatch();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    else if (field === 'id' && !value.includes('\0')) id = value;
    return null;
  };

  for await (const chunk of source) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    if (first && buf.charCodeAt(0) === 0xfeff) buf = buf.slice(1);
    first = false;
    let nl = buf.search(/\r\n|\r|\n/);
    while (nl >= 0) {
      const line = buf.slice(0, nl);
      const sepLen = buf.startsWith('\r\n', nl) ? 2 : 1;
      // A lone trailing \r may be the first half of \r\n split across chunks.
      if (buf[nl] === '\r' && nl + 1 === buf.length) break;
      buf = buf.slice(nl + sepLen);
      const f = handleLine(line);
      if (f) yield f;
      nl = buf.search(/\r\n|\r|\n/);
    }
  }
  // A frame not terminated by a blank line before EOF is discarded (it may be truncated).
  if (buf.endsWith('\r')) {
    const f = handleLine(buf.slice(0, -1));
    if (f) yield f;
  }
}
