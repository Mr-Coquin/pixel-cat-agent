'use strict';

const { ApiError } = require('./api-error');

/**
 * Reads a text/event-stream response and hands every parsed `data:` chunk over.
 * Both supported chat dialects (MiniMax and OpenAI-compatible) stream the same
 * framing, so the wire reading lives here once.
 *
 * The stream is read line by line: some servers end the lines with CRLF, and
 * waiting for a bare «\n\n» there would hold the whole answer until the end.
 * An error thrown by handleChunk stops the reading and reaches the caller.
 */
async function readSse(response, handleChunk) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payloadText = trimmed.slice(5).trim();
    if (!payloadText || payloadText === '[DONE]') return;
    let chunk;
    try {
      chunk = JSON.parse(payloadText);
    } catch {
      return; // ignore a malformed chunk
    }
    handleChunk(chunk);
  };

  const read = async () => {
    try {
      return await reader.read();
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new ApiError('Соединение с API оборвалось посреди ответа — попробуйте ещё раз.', { code: 'STREAM_BROKEN' });
    }
  };

  try {
    while (true) {
      const { value, done } = await read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let start = 0;
      let end = buffer.indexOf('\n');
      while (end !== -1) {
        handleLine(buffer.slice(start, end));
        start = end + 1;
        end = buffer.indexOf('\n', start);
      }
      buffer = buffer.slice(start);
    }
    // The last frame may arrive without a trailing line break.
    handleLine(buffer + decoder.decode());
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
}

module.exports = { readSse };
