'use strict';

const { randomUUID } = require('node:crypto');

const { readSse } = require('./sse');

/**
 * Turns a /chat/completions response into one assistant message. Both dialects
 * answer in the same shape, so the assembly lives here once; a dialect only
 * brings `toError(body)`, which returns an ApiError when the body is an error
 * and null otherwise.
 */

/** Every call needs an id: the tool result is tied to the call by it. */
function finishCalls(calls) {
  const named = (calls ?? []).filter((call) => call?.function?.name);
  for (const call of named) {
    if (!call.id) call.id = `call_${randomUUID()}`;
  }
  return named.length ? named : undefined;
}

/** A plain JSON completion: the non-streaming answer. */
function readCompletion(body, toError) {
  const failure = toError(body);
  if (failure) throw failure;
  const choice = body?.choices?.[0];
  const message = choice?.message ?? {};
  return {
    role: 'assistant',
    content: message.content ?? '',
    reasoning_content: message.reasoning_content ?? message.reasoning ?? undefined,
    tool_calls: finishCalls(message.tool_calls),
    finish_reason: choice?.finish_reason ?? 'stop',
  };
}

/** A streamed completion; onDelta receives { type: 'text' | 'reasoning', text }. */
async function readChatStream(response, { onDelta, toError }) {
  // Some servers ignore `stream: true`, and some report an error with HTTP 200:
  // in both cases a single JSON document comes instead of the stream.
  if (/application\/json/i.test(response.headers.get('content-type') ?? '')) {
    const message = readCompletion(await response.json(), toError);
    if (message.reasoning_content) onDelta?.({ type: 'reasoning', text: message.reasoning_content });
    if (message.content) onDelta?.({ type: 'text', text: message.content });
    return message;
  }

  let text = '';
  let reasoning = '';
  let finishReason = null;
  let lastKey = 0;
  const toolCalls = new Map();

  await readSse(response, (chunk) => {
    const failure = toError(chunk);
    if (failure) throw failure;
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    // OpenAI-style `reasoning` and DeepSeek-style `reasoning_content` are the
    // same thing under different names; the contract keeps reasoning_content.
    const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
    if (reasoningDelta) {
      reasoning += reasoningDelta;
      onDelta?.({ type: 'reasoning', text: reasoningDelta });
    }
    if (delta.content) {
      text += delta.content;
      onDelta?.({ type: 'text', text: delta.content });
    }
    for (const call of delta.tool_calls ?? []) {
      // Not every server numbers the calls: without an index a new id starts a
      // new call, and a piece without an id continues the previous one.
      const key = call.index ?? call.id ?? lastKey;
      lastKey = key;
      const entry = toolCalls.get(key) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (call.id) entry.id = call.id;
      if (call.type) entry.type = call.type;
      if (call.function?.name) entry.function.name += call.function.name;
      if (call.function?.arguments) entry.function.arguments += call.function.arguments;
      toolCalls.set(key, entry);
    }
  });

  const calls = finishCalls([...toolCalls.values()]);
  return {
    role: 'assistant',
    content: text,
    reasoning_content: reasoning || undefined,
    tool_calls: calls,
    finish_reason: finishReason ?? (calls ? 'tool_calls' : 'stop'),
  };
}

module.exports = { readChatStream, readCompletion };
