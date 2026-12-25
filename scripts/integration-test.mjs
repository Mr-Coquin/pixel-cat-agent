/**
 * End-to-end check of the agent and the speech-to-text path against a mock
 * API server. It proves that the request format, the streaming parser, the
 * tool loop and the multipart upload all work together — for the MiniMax
 * preset and for an OpenAI-compatible one.
 *
 * Run with: node scripts/integration-test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';

import { startMockServer } from './mock-api.mjs';

const require = createRequire(import.meta.url);
const { createTools } = require('../electron/agent/tools.js');
const { runAgent, SessionStore } = require('../electron/agent/loop.js');
const { createProvider, listProviders, deriveProviderId, getPreset } = require('../electron/agent/providers.js');

/**
 * Checks a message array against the chat API contract:
 *  - a user message never follows another user message;
 *  - an assistant message with tool calls is followed by exactly one tool
 *    message per call, each carrying the matching tool_call_id;
 *  - a tool message never appears without an id.
 */
function validateConversation(messages, label) {
  for (let i = 1; i < messages.length; i += 1) {
    if (messages[i].role !== 'user') continue;
    assert.notEqual(messages[i - 1].role, 'user', `${label}: два user подряд на позиции ${i}`);
  }
  for (const message of messages) {
    if (message.role === 'tool') {
      assert.ok(message.tool_call_id, `${label}: у tool-сообщения нет tool_call_id`);
      assert.ok(message.content !== undefined, `${label}: у tool-сообщения нет content`);
    }
    if (message.role === 'assistant' && message.tool_calls) {
      for (const call of message.tool_calls) {
        assert.ok(call.id, `${label}: у вызова инструмента нет id`);
        assert.ok(call.function?.name, `${label}: у вызова инструмента нет name`);
        assert.ok(call.function?.arguments !== undefined, `${label}: у вызова инструмента нет arguments`);
      }
    }
  }
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
    const expected = message.tool_calls.map((call) => call.id);
    const actual = [];
    for (let j = i + 1; j < messages.length && messages[j].role === 'tool'; j += 1) {
      actual.push(messages[j].tool_call_id);
    }
    assert.deepEqual(actual, expected, `${label}: tool_call_id не совпадают с вызовами`);
  }
}

const received = { chatBodies: [], asr: [] };
const mock = await startMockServer(0, received);
const baseUrl = mock.baseUrl;

// --- prepare a small working folder ---------------------------------------
const root = await mkdtemp(join(tmpdir(), 'pixel-cat-int-'));
await writeFile(join(root, 'отчёт.md'), 'квартальные цифры', 'utf8');

const petStates = [];
const tools = createTools({ getRoot: () => root, onPetState: async (state) => petStates.push(state) });

const settings = {
  api: {
    provider: 'minimax',
    baseUrl,
    apiKey: 'mock-key',
    model: 'MiniMax-M3.1-Flash',
    reasoningEffort: 'max',
    maxCompletionTokens: 2048,
    asrModel: 'asr-1.0',
    asrLanguage: '',
  },
  agent: { systemPrompt: 'Ты — тестовый кот.', workingDir: root, maxIterations: 5, temperature: 1 },
  audio: { autoSendTranscript: false, silenceMs: 1200, minSpeechMs: 500, maxSegmentMs: 30000 },
};

// --- 1. the provider registry ----------------------------------------------
const providers = listProviders();
assert.deepEqual(providers.map((preset) => preset.id), ['minimax', 'openai', 'nvidia', 'custom'], 'ожидались четыре пресета');
assert.equal(deriveProviderId('https://api.minimax.io/v1'), 'minimax', 'старый URL MiniMax мигрирует в minimax');
assert.equal(deriveProviderId('https://api.openai.com/v1'), 'openai', 'URL OpenAI распознаётся');
assert.equal(deriveProviderId('https://integrate.api.nvidia.com/v1'), 'nvidia', 'URL NVIDIA распознаётся');
assert.equal(deriveProviderId('http://127.0.0.1:8731/v1'), 'custom', 'незнакомый URL становится своим endpoint');
assert.equal(deriveProviderId(''), 'minimax', 'пустой URL — пресет по умолчанию');
console.log('  ok   реестр провайдеров и миграция старого URL');

// --- 2. the model list (MiniMax preset) -----------------------------------
const providerMini = createProvider(settings.api);
const models = await providerMini.listModels();
assert.deepEqual(models, ['MiniMax-M3.1-Flash', 'MiniMax-M3']);
console.log('  ok   список моделей получен');

// --- 3. a full agent turn with a tool call (MiniMax preset) ---------------
const sessionDir = await mkdtemp(join(tmpdir(), 'pixel-cat-sessions-'));
const sessionStore = new SessionStore(sessionDir);
const session = sessionStore.load('s-test');

const deltas = [];
const toolEvents = [];
const result = await runAgent({
  settings,
  tools,
  session,
  text: 'Что лежит в рабочей папке?',
  onEvent: (event) => {
    if (event.type === 'text.delta') deltas.push(event.text);
    if (event.type === 'tool.start' || event.type === 'tool.end') toolEvents.push(event);
  },
});

assert.ok(deltas.join('').includes('Смотрю папку.'), 'текст первого хода не пришёл');
assert.ok(result.text.includes('отчёт.md'), 'финальный ответ не пришёл');
assert.equal(result.iterations, 2, 'ожидались два хода: вызов инструмента и ответ');

const start = toolEvents.find((event) => event.type === 'tool.start');
const end = toolEvents.find((event) => event.type === 'tool.end');
assert.equal(start.name, 'list_files');
assert.equal(end.ok, true);

const toolMessage = session.messages.find((message) => message.role === 'tool');
assert.ok(toolMessage, 'сообщение с результатом инструмента не сохранено');
assert.ok(toolMessage.content.includes('отчёт.md'), 'инструмент не увидел файл');
console.log('  ok   агент вызвал инструмент и получил содержимое папки');

// --- 4. the request that reached the server --------------------------------
const request = received.chatBodies[0];
assert.equal(request.model, 'MiniMax-M3.1-Flash');
assert.equal(request.stream, true);
assert.equal(request.reasoning_effort, 'max', 'пресет MiniMax отправляет reasoning_effort');
assert.equal(request.messages[0].role, 'system');
assert.ok(request.messages[0].content.includes(root), 'в системный промпт не попал путь к рабочей папке');
assert.ok(Array.isArray(request.tools) && request.tools.length === 6, 'инструменты не отправлены');
assert.ok(request.tools.some((tool) => tool.function.name === 'list_files'));
assert.ok(
  received.chatBodies[1].messages.some((message) => message.role === 'tool'),
  'результат инструмента не ушёл обратно в модель',
);
console.log('  ok   запрос к модели собран верно');

// --- 5. the second turn keeps the conversation valid ------------------------
const second = await runAgent({
  settings,
  tools,
  session,
  text: 'А ещё что там?',
  onEvent: () => {},
});
assert.ok(second.text.includes('отчёт.md'), 'второй ответ не пришёл');

const secondRequest = received.chatBodies[2];
validateConversation(secondRequest.messages, 'второй запрос');

const conversation = secondRequest.messages;
assert.equal(conversation[0].role, 'system');
assert.equal(conversation[1].role, 'user');
assert.equal(conversation[1].content, 'Что лежит в рабочей папке?', 'первый вопрос должен идти до ответа');

const assistantWithTool = conversation.find((message) => message.role === 'assistant' && message.tool_calls?.length);
assert.ok(assistantWithTool, 'ассистент не сохранил tool_calls');

const toolReply = conversation.find((message) => message.role === 'tool');
assert.ok(toolReply, 'ответ инструмента не попал в историю');
assert.equal(toolReply.tool_call_id, assistantWithTool.tool_calls[0].id, 'tool_call_id не совпадает с вызовом');

const last = conversation[conversation.length - 1];
assert.equal(last.role, 'user');
assert.equal(last.content, 'А ещё что там?', 'новый вопрос должен стоять последним');
console.log('  ok   второй ход сохраняет корректную историю диалога');

// --- 6. speech to text with a real WAV (MiniMax dialect) -------------------
const audioSource = await readFile(new URL('../renderer/audio.js', import.meta.url), 'utf8');
const sandbox = { console };
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(audioSource, sandbox);
const { encodeWav } = sandbox.window.CatAudio;

const wav = Buffer.from(encodeWav(new Float32Array(16000).fill(0.2), 16000));
const asr = await providerMini.transcribe({ wav, filename: 'clip.wav' });
assert.equal(asr.text, 'это проверка распознавания');

let minimaxAsr = received.asr[received.asr.length - 1];
assert.ok(minimaxAsr.path.includes('/speech_to_text'), 'MiniMax-провайдер должен ходить в speech_to_text');
assert.ok(minimaxAsr.raw.includes('RIFF'), 'сервер не получил RIFF-заголовок');
assert.ok(minimaxAsr.raw.includes('WAVE'), 'сервер не получил WAV-заголовок');
assert.ok(minimaxAsr.raw.includes('asr-1.0'), 'модель распознавания не отправлена');
assert.ok(minimaxAsr.raw.includes('name="file"'), 'файл не отправлен полем file');
assert.ok(!minimaxAsr.raw.includes('name="language"'), 'язык не должен уходить полем формы');
assert.equal(minimaxAsr.headers.language, undefined, 'пустой язык не должен отправляться');

// The language hint is an HTTP header in the MiniMax dialect, not a form field.
await providerMini.transcribe({ wav, filename: 'clip.wav', language: 'ru' });
minimaxAsr = received.asr[received.asr.length - 1];
assert.equal(minimaxAsr.headers.language, 'ru', 'язык должен уходить заголовком language');
assert.ok(!minimaxAsr.raw.includes('name="language"'), 'язык не должен уходить полем формы');
console.log('  ok   WAV загружен в speech_to_text корректно');

// --- 7. the second preset: an OpenAI-compatible provider -------------------
const settingsOpenai = {
  ...settings,
  api: {
    provider: 'openai',
    baseUrl,
    apiKey: 'mock-key',
    model: 'gpt-test-4o-mini',
    reasoningEffort: 'high',
    maxCompletionTokens: 1024,
    asrModel: 'whisper-test',
    asrLanguage: '',
  },
};
const providerOpenai = createProvider(settingsOpenai.api);
assert.equal(providerOpenai.asr, 'openai', 'пресет OpenAI поддерживает распознавание');

const session2 = sessionStore.load('s-openai');
const chatBeforeOpenai = received.chatBodies.length;
const result2 = await runAgent({
  settings: settingsOpenai,
  tools,
  session: session2,
  text: 'Что лежит в рабочей папке?',
  onEvent: () => {},
});
assert.ok(result2.text.includes('отчёт.md'), 'второй пресет не ответил');
assert.equal(result2.iterations, 2, 'второй пресет: ожидались два хода');

const openaiRequests = received.chatBodies.slice(chatBeforeOpenai);
assert.equal(openaiRequests.length, 2, 'второй пресет: ожидались два запроса');
const [openaiRequest, openaiToolRequest] = openaiRequests;
assert.equal(openaiRequest.model, 'gpt-test-4o-mini');
assert.equal(openaiRequest.reasoning_effort, undefined, 'пресет без reasoning не должен отправлять reasoning_effort');
assert.equal(openaiRequest.max_completion_tokens, 1024, 'пресет OpenAI отправляет max_completion_tokens');
assert.equal(openaiRequest.max_tokens, undefined, 'параметр лимита токенов должен выбираться пресетом');
assert.ok(Array.isArray(openaiRequest.tools) && openaiRequest.tools.length === 6, 'инструменты не отправлены вторым пресетом');

// The mock streamed the tool-call arguments piece by piece: the client must
// have assembled them back into one JSON document.
const openaiAssistant = openaiToolRequest.messages.find((message) => message.role === 'assistant' && message.tool_calls?.length);
assert.ok(openaiAssistant, 'второй пресет: ассистент не сохранил tool_calls');
assert.equal(openaiAssistant.tool_calls[0].id, 'call_1');
assert.equal(openaiAssistant.tool_calls[0].function.name, 'list_files');
assert.equal(openaiAssistant.tool_calls[0].function.arguments, '{"path":""}', 'аргументы из кусочков не собраны');
console.log('  ok   второй пресет: стрим собрал вызов инструмента из кусочных аргументов');

const second2 = await runAgent({
  settings: settingsOpenai,
  tools,
  session: session2,
  text: 'А ещё что там?',
  onEvent: () => {},
});
assert.ok(second2.text.includes('отчёт.md'), 'второй пресет: второй ответ не пришёл');
console.log('  ok   второй пресет: второй ход с историей и инструментами');

// The OpenAI-style error shape is unwrapped into a readable message.
const providerErr = createProvider({ provider: 'openai', baseUrl, apiKey: 'mock-key', model: 'gpt-test-err' });
await assert.rejects(
  () => providerErr.streamChat({ messages: [{ role: 'user', content: 'привет' }] }),
  /Ключ API отклонён/,
);
console.log('  ok   второй пресет: ошибка OpenAI-формата превращается в понятный текст');

// --- 8. transcription through the OpenAI-compatible dialect ----------------
const asr2 = await providerOpenai.transcribe({ wav, filename: 'clip.wav', language: 'ru' });
assert.equal(asr2.text, 'это проверка распознавания');
let openaiAsr = received.asr[received.asr.length - 1];
assert.ok(openaiAsr.path.includes('/audio/transcriptions'), 'OpenAI-провайдер должен ходить в audio/transcriptions');
assert.ok(openaiAsr.raw.includes('whisper-test'), 'модель распознавания не отправлена');
assert.ok(openaiAsr.raw.includes('name="file"'), 'файл не отправлен полем file');
assert.ok(openaiAsr.raw.includes('name="language"'), 'в OpenAI-диалекте язык уходит полем формы');
assert.equal(openaiAsr.headers.language, undefined, 'язык не должен уходить заголовком');

await providerOpenai.transcribe({ wav, filename: 'clip.wav' });
openaiAsr = received.asr[received.asr.length - 1];
assert.ok(!openaiAsr.raw.includes('name="language"'), 'пустой язык не должен уходить полем формы');
console.log('  ok   WAV загружен в audio/transcriptions корректно');

// --- 9. a provider without speech recognition says so explicitly -----------
const providerNvidia = createProvider({ provider: 'nvidia', baseUrl, apiKey: 'mock-key', model: 'test-model' });
assert.equal(providerNvidia.asr, null, 'у NVIDIA NIM нет распознавания');
await assert.rejects(
  async () => providerNvidia.transcribe({ wav, filename: 'clip.wav' }),
  /Расшифровка речи недоступна/,
);
console.log('  ok   провайдер без ASR даёт явную ошибку, а не молчаливое падение');

// --- 10. the dialog contract holds for every request of both dialects -----
for (const [index, body] of received.chatBodies.entries()) {
  validateConversation(body.messages, `запрос ${index}`);
}
console.log('  ok   контракт диалога соблюдён во всех запросах обоих диалектов');

// --- 11. the session is persisted -------------------------------------------
sessionStore.save(session);
const reloaded = sessionStore.load('s-test');
assert.ok(reloaded.messages.length >= 8, 'сессия не сохранилась целиком');
assert.equal(reloaded.messages[0].role, 'user', 'первым в сессии должен идти вопрос');
console.log('  ok   сессия сохранена на диск');

mock.close();
console.log('\nвсе интеграционные проверки пройдены');
