'use strict';

/**
 * The provider registry. One place that knows which presets exist and which
 * dialect each of them speaks; everything above (loop, IPC, UI) works through
 * createProvider() and never imports a dialect client directly.
 *
 * A preset declares:
 *  - kind      — the dialect client that implements it (minimax | openai);
 *  - asr       — the ASR dialect ('minimax' | 'openai') or null when the
 *               provider has no speech recognition at all;
 *  - reasoning — whether reasoning_effort is a real parameter of this provider;
 *  - maxTokensParam — max_completion_tokens (OpenAI, MiniMax) vs max_tokens
 *               (NVIDIA NIM and arbitrary compatible servers, where it is the
 *               widely implemented name).
 */

const minimax = require('./minimax');
const openai = require('./openai-compat');
const { ApiError } = require('./api-error');

const PRESETS = [
  {
    id: 'minimax',
    label: 'MiniMax',
    hint: 'API MiniMax: чат, инструменты, распознавание речи',
    baseUrl: 'https://api.minimax.io/v1',
    model: 'MiniMax-M3.1-Flash',
    asrModel: 'asr-1.0',
    kind: 'minimax',
    asr: 'minimax',
    reasoning: true,
    maxTokensParam: 'max_completion_tokens',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    hint: 'Официальный OpenAI: чат, инструменты, Whisper',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    asrModel: 'whisper-1',
    kind: 'openai',
    asr: 'openai',
    reasoning: false,
    maxTokensParam: 'max_completion_tokens',
  },
  {
    id: 'nvidia',
    label: 'NVIDIA NIM',
    hint: 'NVIDIA NIM: чат и инструменты, распознавания речи нет',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'meta/llama-3.1-8b-instruct',
    asrModel: '',
    kind: 'openai',
    asr: null,
    reasoning: false,
    maxTokensParam: 'max_tokens',
  },
  {
    id: 'custom',
    label: 'Свой endpoint',
    hint: 'Любой OpenAI-совместимый API: базовый URL и модель',
    baseUrl: '',
    model: '',
    asrModel: '',
    kind: 'openai',
    // The custom endpoint is OpenAI-compatible, so transcription goes to
    // /audio/transcriptions; a server without it answers 404 and the error
    // says so explicitly instead of failing silently.
    asr: 'openai',
    reasoning: false,
    maxTokensParam: 'max_tokens',
  },
];

const CUSTOM = PRESETS.find((preset) => preset.id === 'custom');

/** The preset by id; an unknown id degrades to the custom preset, never to a crash. */
function getPreset(id) {
  return PRESETS.find((preset) => preset.id === String(id ?? '').trim()) ?? CUSTOM;
}

/** Presets for the UI: no dialect internals, just what the form needs. */
function listProviders() {
  return PRESETS.map((preset) => ({
    id: preset.id,
    label: preset.label,
    hint: preset.hint,
    baseUrl: preset.baseUrl,
    model: preset.model,
    asrModel: preset.asrModel,
    asr: Boolean(preset.asr),
    reasoning: preset.reasoning,
  }));
}

/**
 * Which preset an old settings file belonged to, by the base URL it used.
 * Settings written before providers existed carry no `provider` field — this
 * maps them so nothing is lost and the key keeps working.
 */
function deriveProviderId(baseUrl) {
  const raw = String(baseUrl ?? '').toLowerCase();
  if (/minimax/.test(raw)) return 'minimax';
  if (/api\.openai\.com/.test(raw)) return 'openai';
  if (/nvidia/.test(raw)) return 'nvidia';
  if (raw) return 'custom';
  return 'minimax';
}

/**
 * Binds the settings of one API connection to its dialect client. The caller
 * (loop.js, main.js IPC) sees a single interface regardless of the preset.
 */
function createProvider(api) {
  const preset = getPreset(api?.provider);
  const client = preset.kind === 'minimax' ? minimax : openai;

  const baseUrl = String(api?.baseUrl ?? '').trim() || preset.baseUrl;
  const model = String(api?.model ?? '').trim() || preset.model;
  const apiKey = String(api?.apiKey ?? '');
  const asrModel = String(api?.asrModel ?? '').trim() || preset.asrModel || undefined;
  const reasoningEffort = preset.reasoning ? (api?.reasoningEffort || 'max') : null;
  const maxCompletionTokens = Number(api?.maxCompletionTokens) || 8192;
  const maxTokensParam = preset.maxTokensParam;

  // A separate recognition endpoint wins over the chat provider: its dialect
  // is MiniMax for a MiniMax address and OpenAI-compatible otherwise.
  const asrBaseUrl = String(api?.asrBaseUrl ?? '').trim();
  const asrSeparate = Boolean(asrBaseUrl);
  const asrKind = asrSeparate ? (/minimax/i.test(asrBaseUrl) ? 'minimax' : 'openai') : preset.asr;
  const asrClient = asrKind === 'minimax' ? minimax : openai;
  // The separate key belongs to the separate address only: once the address is
  // cleared, a leftover key must not be sent to the chat provider.
  const asrKey = (asrSeparate && String(api?.asrApiKey ?? '')) || apiKey;
  const asrModelFinal = asrSeparate
    ? (String(api?.asrModel ?? '').trim() || (asrKind === 'minimax' ? 'asr-1.0' : 'whisper-1'))
    : asrModel;

  return {
    id: preset.id,
    label: preset.label,
    baseUrl,
    model,
    /** null means this provider has no speech recognition at all. */
    asr: asrKind,
    asrModel: asrModelFinal,

    streamChat: (params = {}) => client.streamChat({
      baseUrl,
      apiKey,
      model,
      messages: params.messages,
      tools: params.tools,
      reasoningEffort,
      maxCompletionTokens,
      maxTokensParam,
      signal: params.signal,
      onDelta: params.onDelta,
    }),

    chatCompletion: (params = {}) => client.chatCompletion({
      baseUrl,
      apiKey,
      model,
      messages: params.messages,
      tools: params.tools,
      reasoningEffort,
      maxCompletionTokens,
      maxTokensParam,
      signal: params.signal,
    }),

    transcribe: (params = {}) => {
      if (!asrKind) {
        throw new ApiError(
          `Расшифровка речи недоступна: у провайдера «${preset.label}» нет распознавания. Укажите отдельный адрес распознавания в «Настройках API» — запись пока сохранится в файл без текста.`,
          { code: 'ASR_UNAVAILABLE' },
        );
      }
      return asrClient.transcribe({
        baseUrl: asrSeparate ? asrBaseUrl : baseUrl,
        apiKey: asrKey,
        model: asrModelFinal,
        language: params.language ?? '',
        wav: params.wav,
        filename: params.filename,
        signal: params.signal,
      });
    },

    listModels: (params = {}) => client.listModels({ baseUrl, apiKey, signal: params.signal }),
  };
}

module.exports = {
  PRESETS,
  getPreset,
  listProviders,
  deriveProviderId,
  createProvider,
  ApiError,
};
