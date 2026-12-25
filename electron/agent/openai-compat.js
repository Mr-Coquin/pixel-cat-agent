'use strict';

/**
 * The OpenAI-compatible dialect of the chat API. Serves the OpenAI, NVIDIA NIM
 * and "custom endpoint" presets: any server that speaks /chat/completions,
 * /models and (optionally) /audio/transcriptions.
 *
 * Differences from the MiniMax dialect, kept deliberate:
 *  - errors come as { error: { message, type, code } };
 *  - reasoning streams in `delta.reasoning` or `delta.reasoning_content`
 *    (DeepSeek-style) and is assembled into reasoning_content either way, so
 *    the dialog contract of loop.js stays identical across providers;
 *  - the token-limit parameter is chosen by the preset (`max_tokens` for the
 *    broadly compatible servers, `max_completion_tokens` for OpenAI itself);
 *  - the base URL keeps any path prefix the user gave: proxies serve the API
 *    under their own prefix, and only a bare host gets the /v1 convention.
 */

const { ApiError, fetchWithTimeout } = require('./api-error');
const { readChatStream, readCompletion } = require('./chat-response');

const MODELS_TIMEOUT_MS = 20_000;
const ASR_TIMEOUT_MS = 180_000;

/**
 * Keeps the user's path prefix: `https://api.openai.com` → `…/v1`, but
 * `https://proxy.example.com/openai` stays as given.
 */
function normalizeBaseUrl(input, fallback = '') {
  const raw = String(input ?? '').trim() || fallback;
  if (!raw) return '';
  const withoutTrailing = raw.replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(withoutTrailing)) return withoutTrailing.slice(0, -'/chat/completions'.length);
  if (/^https?:\/\/[^/]+$/i.test(withoutTrailing)) return `${withoutTrailing}/v1`;
  return withoutTrailing;
}

function apiError(status, body, context = '') {
  const err = body?.error;
  const raw = String(err?.message ?? body?.message ?? '');
  const code = err?.code ?? null;
  let message;
  if (status === 401 || /invalid_api_key|incorrect api key|unauthorized/i.test(`${raw} ${code}`)) {
    message = 'Ключ API отклонён. Проверь ключ в настройках.';
  } else if (status === 429) {
    message = 'Сработал лимит запросов — попробуй позже.';
  } else if (status === 404 && context === 'asr') {
    message = 'Распознавание речи недоступно: у этого адреса нет /audio/transcriptions. Укажите отдельный адрес распознавания в «Настройках API».';
  } else if (status === 404) {
    message = 'Адрес или модель не найдены (HTTP 404) — проверьте базовый URL и имя модели.';
  } else if (status >= 500) {
    message = `Провайдер вернул HTTP ${status}.`;
  } else {
    message = raw ? raw.slice(0, 300) : `Провайдер вернул HTTP ${status}.`;
  }
  return new ApiError(message, { code, status, payload: body });
}

/** An error can arrive with HTTP 200, also in the middle of the stream. */
function bodyError(body) {
  return body?.error ? apiError(200, body) : null;
}

async function httpError(response, context = '') {
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return apiError(response.status, body, context);
}

function authHeaders(apiKey) {
  if (!apiKey) throw new ApiError('Не задан ключ API.', { code: 'NO_KEY' });
  return { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
}

/**
 * Streams a chat completion. Returns the assembled assistant message in the
 * same shape the MiniMax client returns (content, reasoning_content,
 * tool_calls), so loop.js needs no branching.
 */
async function streamChat({
  baseUrl,
  apiKey,
  model,
  messages,
  tools,
  reasoningEffort = null,
  maxCompletionTokens = 8192,
  maxTokensParam = 'max_tokens',
  signal,
  onDelta,
}) {
  const payload = {
    model,
    messages,
    stream: true,
  };
  if (maxCompletionTokens) payload[maxTokensParam] = maxCompletionTokens;
  // Only reasoning-capable presets pass an effort; sending it to a plain chat
  // model is a 400 on the official API.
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
  reasoningEffort = null,
  maxCompletionTokens = 8192,
  maxTokensParam = 'max_tokens',
  signal,
}) {
  const payload = {
    model,
    messages,
  };
  if (maxCompletionTokens) payload[maxTokensParam] = maxCompletionTokens;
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

/**
 * Transcribes a WAV buffer through the OpenAI-compatible endpoint. The
 * language hint is a plain form field here, unlike the MiniMax header.
 */
async function transcribe({ baseUrl, apiKey, model = 'whisper-1', language = '', wav, filename = 'clip.wav', signal }) {
  if (!apiKey) throw new ApiError('Не задан ключ API.', { code: 'NO_KEY' });
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), filename);
  form.append('model', model);
  if (language) form.append('language', language);

  const response = await fetchWithTimeout(`${normalizeBaseUrl(baseUrl)}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal,
  }, ASR_TIMEOUT_MS);
  if (!response.ok) throw await httpError(response, 'asr');
  const body = await response.json();
  return {
    text: String(body?.text ?? '').trim(),
    duration: body?.duration ?? null,
    traceId: null,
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
