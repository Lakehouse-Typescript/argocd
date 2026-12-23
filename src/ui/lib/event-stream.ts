/** Reads server-sent events, the form in which the API server streams messages to browsers. */

/** A line longer than this is not a message of the API server. */
const MAX_LINE = 256 * 1024 * 1024;

/** The data of each event in a body. */
export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string, void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // Pieces of an unfinished line. They are joined once, since a line may come in thousands of pieces.
  let pending: string[] = [];
  let size = 0;
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      let start = 0;
      for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
        pending.push(text.slice(start, end));
        const line = pending.join('').replace(/\r$/, '');
        pending = [];
        size = 0;
        start = end + 1;
        if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
        else if (line === '' && data.length > 0) {
          yield data.join('\n');
          data = [];
        }
      }
      if (done) return;
      pending.push(text.slice(start));
      size += text.length - start;
      if (size > MAX_LINE) throw new RangeError('a message of the server is too long');
    }
  } finally {
    // Closes the connection when the caller stops early.
    await reader.cancel().catch(() => undefined);
  }
}
