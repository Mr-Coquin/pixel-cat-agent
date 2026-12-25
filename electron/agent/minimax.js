'use strict';

/**
 * The MiniMax dialect of the chat API. One of the providers, not "the" API:
 * the provider registry (providers.js) picks this client for the MiniMax
 * preset.
 *
 * Chat uses the OpenAI-compatible endpoint:
 *   POST {baseUrl}/chat/completions   (SSE, reasoning_content, reasoning_effort)
 * Speech-to-text uses the dedicated ASR endpoint:
 *   POST {baseUrl}/speech_to_text     (multipart, model=asr-1.0, language header)
 * Errors come in two shapes: { base_resp: { status_code, status_msg } } and
 * { type: 'error', error: { message: '... (1004)' } }.
 */

const { ApiError, fetchWithTimeout } = require('./api-error');
const { readChatStream, readCompletion } = require('./chat-response');

const MODELS_TIMEOUT_MS = 20_000;
const ASR_TIMEOUT_MS = 180_000;

/** Accepts "https://api.minimax.io", "https://api.minimax.io/v1/" and keeps the /v1 suffix. */
function normalizeBaseUrl(input) {
  const raw = String(input ?? '').trim() || 'https://api.minimax.io/v1';
  const withoutTrailing = raw.replace(/\/+$/, '');
  if (/\/v\d+$/.test(withoutTrailing)) return withoutTrailing;
  if (/\/v1\/chat\/completions$/.test(withoutTrailing)) return withoutTrailing.slice(0, -'/chat/completions'.length);
  return `${withoutTrailing}/v1`;
}

function apiError(status, body) {
  // Two shapes in the wild: { base_resp: { status_code, status_msg } } and
  // { type: 'error', error: { message: '... (1004)' } }.
  const rawMessage = body?.error?.message ?? '';
  const codeFromMessage = Number(String(rawMessage).match(/\((\d{4})\)/)?.[1] ?? NaN);
  const code = body?.base_resp?.status_code ?? (Number.isFinite(codeFromMessage) ? codeFromMessage : null);
  const statusMsg = body?.base_resp?.status_msg ?? rawMessage ?? '';
  const known = {
    1001: 'Истекло время ожидания ответа MiniMax.',
    1002: 'Сработал лимит запросов MiniMax — попробуй позже.',
    1004: 'Ключ API отклонён. Проверь ключ в настройках.',
    1008: 'Недостаточно баланса на аккаунте MiniMax.',
    1013: 'Внутренняя ошибка MiniMax.',
    1027: 'Ответ не прошёл проверку содержимого.',
    1039: 'Превышен лимит токенов.',
    2013: 'Некорректный параметр запроса.',
  };
  const message = known[code] ?? (statusMsg ? String(statusMsg).slice(0, 300) : `MiniMax вернул HTTP ${status}.`);
  return new ApiError(message, { code, status, payload: body });
}

/** MiniMax reports some failures with HTTP 200 and a non-zero status_code. */
function bodyError(body) {
  return body?.base_resp?.status_code || body?.error ? apiError(200, body) : null;
}

async function httpError(response) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return apiError(response.status, body);
}

function authHeaders(apiKey) {
  if (!apiKey) throw new ApiError('Не задан ключ API.', { code: 1004 });
  return { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
}

/**
 * Streams a chat completion.
 * onDelta receives { type: 'text' | 'reasoning', text }.
 * Returns the assembled assistant message (content, reasoning_content, tool_calls).
 */
async function streamChat({
  baseUrl,
  apiKey,
  model,
  messages,
  tools,
  reasoningEffort = 'max',
  maxCompletionTokens = 8192,
  signal,
  onDelta,
}) {
  const payload = {
    model,
    messages,
    stream: true,
    max_completion_tokens: maxCompletionTokens,
  };
  if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
  if (tools?.length) payload.tools = tools;

  const response = await fetch(`${normalizeBaseUrl(baseUrl)}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(apiKey),
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) throw await httpError(response);

  return readChatStream(response, { onDelta, toError: bodyError });
}

/** Non-streaming fallback — used when a streamed turn reports tool calls but no payload. */
async function chatCompletion({
  baseUrl,
  apiKey,
  model,
  messages,
  tools,
  reasoningEffort = 'max',
  maxCompletionTokens = 8192,
  signal,
}) {
  const payload = {
    model,
    messages,
    max_completion_tokens: maxCompletionTokens,
  };
  if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
  if (tools?.length) payload.tools = tools;

  const response = await fetch(`${normalizeBaseUrl(baseUrl)}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(apiKey),
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) throw await httpError(response);
  return readCompletion(await response.json(), bodyError);
}

/** Transcribes a WAV buffer through the MiniMax ASR endpoint. */
async function transcribe({ baseUrl, apiKey, model = 'asr-1.0', language = '', wav, filename = 'clip.wav', signal }) {
  if (!apiKey) throw new ApiError('Не задан ключ API.', { code: 1004 });
  const form = new FormData();
  form.append('model', model);
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), filename);

  // The API takes the language hint as an HTTP header, not as a form field.
  // An empty value enables mixed-language recognition.
  const headers = { Authorization: `Bearer ${apiKey}` };
  if (language) headers.language = language;

  const response = await fetchWithTimeout(`${normalizeBaseUrl(baseUrl)}/speech_to_text`, {
    method: 'POST',
    headers,
    body: form,
    signal,
  }, ASR_TIMEOUT_MS);
  if (!response.ok) throw await httpError(response);
  const body = await response.json();
  if (body?.base_resp?.status_code) throw apiError(200, body);
  return {
    text: String(body?.text ?? '').trim(),
    duration: body?.duration ?? null,
    traceId: body?.trace_id ?? null,
  };
}

async function listModels({ baseUrl, apiKey, signal }) {
  const response = await fetchWithTimeout(`${normalizeBaseUrl(baseUrl)}/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  }, MODELS_TIMEOUT_MS);
  if (!response.ok) throw await httpError(response);
  const body = await response.json();
  return (body?.data ?? []).map((entry) => entry.id).filter(Boolean);
}

module.exports = { streamChat, chatCompletion, transcribe, listModels, normalizeBaseUrl };
