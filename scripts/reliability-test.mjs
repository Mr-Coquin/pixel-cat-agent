/**
 * Regression checks for failures that used to lose data, hang or leak: broken
 * streams, a stopped agent, damaged files on disk, links out of the working
 * folder and the memory of a long recording.
 *
 * Run with: node scripts/reliability-test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, symlink, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
let failed = 0;
let total = 0;
const check = async (name, fn) => {
  total += 1;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${error?.message ?? error}`);
  }
};
const folder = (name) => mkdtemp(join(tmpdir(), `pixel-cat-${name}-`));

// electron is not available in plain Node: the settings only need two calls.
const profile = await folder('profile');
let encryption = true;
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    app: { getPath: (name) => (name === 'userData' ? profile : join(profile, name)) },
    safeStorage: {
      isEncryptionAvailable: () => encryption,
      encryptString: (text) => Buffer.from(`sealed:${text}`),
      decryptString: (buffer) => buffer.toString().replace(/^sealed:/, ''),
    },
  },
};

const { createTools } = require('../electron/agent/tools.js');
const { runAgent, SessionStore, recentHistory } = require('../electron/agent/loop.js');
const { createProvider } = require('../electron/agent/providers.js');
const { SettingsStore } = require('../electron/settings.js');

const event = (chunk) => `data: ${JSON.stringify(chunk)}\n\n`;
const text = (content) => event({ choices: [{ delta: { content } }] });
const sse = (body) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
const toolCall = (args, id = 'call_1') => event({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: 'list_files', arguments: args } }] }, finish_reason: 'tool_calls' }],
});

/** Answers the requests of one check in turn and remembers what was sent. */
async function withFetch(answers, fn) {
  const original = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), headers: init.headers, body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
    const answer = answers[Math.min(sent.length, answers.length) - 1];
    return typeof answer === 'function' ? answer(init) : answer;
  };
  try {
    return await fn(sent);
  } finally {
    globalThis.fetch = original;
  }
}

const workingDir = await folder('work');
const settings = {
  api: { provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' },
  agent: { systemPrompt: 'тест', workingDir, maxIterations: 4 },
};
const tools = createTools({ getRoot: () => workingDir });
const newSession = () => ({ id: 's-1', title: 'Новый диалог', messages: [] });
const ask = (session, extra = {}) => runAgent({ settings, tools, session, text: 'вопрос', onEvent: () => {}, ...extra });
const chat = createProvider(settings.api);
const oneMessage = { messages: [{ role: 'user', content: 'x' }] };

console.log('поток ответа');

await check('CRLF-поток приходит по частям, а не одним куском в конце', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(text('раз').replaceAll('\n', '\r\n')));
      await gate;
      controller.enqueue(encoder.encode(text(' два').replaceAll('\n', '\r\n')));
      controller.close();
    },
  });
  await withFetch([sse(body)], async () => {
    const seen = [];
    const run = chat.streamChat({ ...oneMessage, onDelta: (delta) => seen.push(delta.text) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const early = seen.join('');
    release();
    assert.equal((await run).content, 'раз два');
    assert.equal(early, 'раз', 'первый кусок ждал конца потока');
  });
});

await check('ошибка посреди потока доходит до пользователя', async () => {
  const body = text('начало') + event({ error: { message: 'модель перегружена' } });
  await withFetch([sse(body)], () => assert.rejects(() => chat.streamChat(oneMessage), /модель перегружена/));
});

await check('ошибка MiniMax с HTTP 200 не превращается в пустой ответ', async () => {
  const minimax = createProvider({ provider: 'minimax', apiKey: 'k' });
  const answer = Response.json({ base_resp: { status_code: 1008, status_msg: 'insufficient balance' } });
  await withFetch([answer], () => assert.rejects(() => minimax.streamChat(oneMessage), /Недостаточно баланса/));
});

await check('сервер без стриминга: ответ одним JSON тоже читается', async () => {
  const answer = Response.json({ choices: [{ message: { content: 'целиком' }, finish_reason: 'stop' }] });
  await withFetch([answer], async () => assert.equal((await chat.streamChat(oneMessage)).content, 'целиком'));
});

await check('вызовы без index не склеиваются в один', async () => {
  const call = (id, name) => ({ id, function: { name, arguments: '{}' } });
  const body = event({ choices: [{ delta: { tool_calls: [call('a', 'list_files'), call('b', 'read_file')] } }] });
  await withFetch([sse(body)], async () => {
    const message = await chat.streamChat(oneMessage);
    assert.deepEqual(message.tool_calls.map((item) => item.function.name), ['list_files', 'read_file']);
  });
});

console.log('ход агента');

await check('временная ошибка сервера повторяется сама', async () => {
  await withFetch([new Response('', { status: 503 }), sse(text('готово'))], async (sent) => {
    assert.equal((await ask(newSession())).text, 'готово');
    assert.equal(sent.length, 2);
  });
});

await check('отклонённый ключ не повторяется', async () => {
  await withFetch([new Response('{}', { status: 401 })], async (sent) => {
    await assert.rejects(() => ask(newSession()), /Ключ API отклонён/);
    assert.equal(sent.length, 1);
  });
});

await check('битые аргументы: модель узнаёт об ошибке, история остаётся валидной', async () => {
  const session = newSession();
  await withFetch([sse(toolCall('{"path": "обрез')), sse(text('понял'))], async (sent) => {
    await ask(session);
    const history = sent[1].body.messages;
    assert.doesNotThrow(() => JSON.parse(history.find((m) => m.tool_calls).tool_calls[0].function.arguments));
    assert.match(history.at(-1).content, /не JSON/);
  });
});

await check('вызов без id получает id, и результат на него ссылается', async () => {
  const session = newSession();
  await withFetch([sse(toolCall('{}', '')), sse(text('ок'))], () => ask(session));
  const call = session.messages.find((m) => m.tool_calls).tool_calls[0];
  assert.ok(call.id);
  assert.equal(session.messages.find((m) => m.role === 'tool').tool_call_id, call.id);
});

await check('«Стоп» посреди ответа сохраняет вопрос и начало ответа', async () => {
  const session = newSession();
  const controller = new AbortController();
  const answer = (init) => sse(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode(text('начало ответа')));
      init.signal.addEventListener('abort', () => stream.error(init.signal.reason));
    },
  }));
  await withFetch([answer], () => assert.rejects(() => ask(session, {
    signal: controller.signal,
    onEvent: () => controller.abort(),
  })));
  assert.deepEqual(session.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(session.messages[1].content, 'начало ответа');
});

await check('«Стоп» во время инструмента: у каждого вызова есть результат', async () => {
  const session = newSession();
  const controller = new AbortController();
  const calls = ['a', 'b'].map((id, index) => ({ index, id, function: { name: 'list_files', arguments: '{}' } }));
  const body = event({ choices: [{ delta: { tool_calls: calls }, finish_reason: 'tool_calls' }] });
  await withFetch([sse(body)], () => assert.rejects(() => ask(session, {
    signal: controller.signal,
    onEvent: (item) => { if (item.type === 'tool.end') controller.abort(); },
  })));
  assert.deepEqual(session.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant']);
});

await check('лимит шагов не объявляется, если агент успел ответить', async () => {
  const notices = [];
  const onEvent = (item) => { if (item.type === 'notice') notices.push(item); };
  const short = { ...settings, agent: { ...settings.agent, maxIterations: 1 } };
  await withFetch([sse(text('ок'))], () => ask(newSession(), { settings: short, onEvent }));
  assert.equal(notices.length, 0);
});

await check('длинный диалог обрезается по границе вопроса', () => {
  const messages = Array.from({ length: 50 }, (_, i) => [
    { role: 'user', content: `в${i} ${'х'.repeat(500)}` },
    { role: 'assistant', content: '', tool_calls: [{ id: `c${i}` }] },
    { role: 'tool', tool_call_id: `c${i}`, content: 'у'.repeat(500) },
  ]).flat();
  const tail = recentHistory(messages, 10_000);
  assert.equal(tail[0].role, 'user');
  assert.ok(tail.length > 3 && tail.length < messages.length);
  assert.equal(tail.at(-1), messages.at(-1));
  // A single huge question is still sent whole.
  assert.equal(recentHistory([{ role: 'user', content: 'x'.repeat(100) }], 10).length, 1);
});

await check('ключ распознавания не уходит чат-провайдеру без отдельного адреса', async () => {
  const provider = createProvider({ provider: 'openai', apiKey: 'chat-key', asrApiKey: 'asr-key', asrBaseUrl: '' });
  await withFetch([Response.json({ text: 'ок' })], async (sent) => {
    await provider.transcribe({ wav: Buffer.alloc(4) });
    assert.equal(sent[0].headers.Authorization, 'Bearer chat-key');
  });
});

console.log('файлы');

await check('битый файл диалога не прячет остальные', async () => {
  const dir = await folder('sessions');
  const store = new SessionStore(dir);
  store.save({ id: 's-good', title: 'Хороший', messages: [{ role: 'user', content: 'x' }], updatedAt: 1 });
  await writeFile(join(dir, 's-bad.json'), '{"messages": [');
  assert.deepEqual(store.list().map((item) => item.id), ['s-good']);
  store.save({ id: 's-good', title: 'Новое имя', messages: [], updatedAt: 2 });
  assert.equal(store.list()[0].title, 'Новое имя', 'список отстаёт от файла');
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), []);
});

await check('идентификатор диалога не может указать на чужой файл', async () => {
  const dir = await folder('sessions');
  const store = new SessionStore(join(dir, 'inner'));
  await writeFile(join(dir, 'victim.json'), '{}');
  assert.throws(() => store.remove('../victim'));
  assert.ok(existsSync(join(dir, 'victim.json')));
});

await check('запись по висячей ссылке не создаёт файл снаружи', async () => {
  const root = await folder('root');
  const outside = await folder('outside');
  try {
    // A junction works without extra rights on Windows.
    await symlink(join(outside, 'нет'), join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    console.log('       (ссылки недоступны — пропущено)');
    return;
  }
  const local = createTools({ getRoot: () => root });
  await assert.rejects(() => local.execute('write_file', { path: 'link', content: 'x' }), /ссылк|выходит за пределы/);
  await assert.rejects(() => local.execute('write_file', { path: 'link/a.txt', content: 'x' }), /ссылк|выходит за пределы/);
  assert.deepEqual(await readdir(outside), []);
});

await check('поиск по содержимому: порядок, номера строк и лимит', async () => {
  const root = await folder('search');
  await mkdir(join(root, 'sub'));
  for (let i = 0; i < 40; i += 1) {
    await writeFile(join(root, 'sub', `f${String(i).padStart(2, '0')}.txt`), 'пусто\nИГЛА тут\n'.repeat(10));
  }
  const found = await createTools({ getRoot: () => root }).execute('search_files', { query: 'игла', mode: 'content' });
  assert.equal(found.count, 200);
  assert.equal(found.matches[0].path, join('sub', 'f00.txt'));
  assert.equal(found.matches[0].line, 2);
});

console.log('настройки');

const settingsFile = join(profile, 'settings.json');

await check('ключ переживает сбой шифрования', async () => {
  new SettingsStore().set({ api: { apiKey: 'secret-key' } });
  assert.ok(!(await readFile(settingsFile, 'utf8')).includes('secret-key'), 'ключ лежит открытым');
  encryption = false;
  new SettingsStore().set({ window: { x: 5 } });
  encryption = true;
  assert.equal(new SettingsStore().get().api.apiKey, 'secret-key');
});

await check('ключ можно стереть', () => {
  new SettingsStore().set({ api: { apiKey: '' } });
  assert.equal(new SettingsStore().get().api.apiKey, '');
});

await check('пустая рабочая папка означает «Документы»', () => {
  assert.equal(new SettingsStore().set({ agent: { workingDir: '' } }).agent.workingDir, join(profile, 'documents'));
});

await check('повреждённый settings.json остаётся рядом копией', async () => {
  await writeFile(settingsFile, '{"api": {"model": "моя');
  const log = console.error;
  console.error = () => {};
  try {
    new SettingsStore().set({ window: { x: 1 } });
  } finally {
    console.error = log;
  }
  assert.match(await readFile(`${settingsFile}.broken`, 'utf8'), /моя/);
});

console.log('звук');

await check('запись копится сразу в 16 кГц и совпадает с исходным сигналом', async () => {
  const sandbox = { console };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(await readFile(new URL('../renderer/audio.js', import.meta.url), 'utf8'), sandbox);
  const { PcmCollector } = sandbox.window.CatAudio;
  for (const rate of [48000, 44100, 16000]) {
    const collector = new PcmCollector(rate);
    const wave = (seconds) => Math.sin(2 * Math.PI * 440 * seconds) * 0.5;
    for (let at = 0; at < rate; at += 4096) {
      const size = Math.min(4096, rate - at);
      collector.push(Float32Array.from({ length: size }, (_, i) => wave((at + i) / rate)));
    }
    const { wav, durationMs } = collector.toWav();
    assert.ok(Math.abs(durationMs - 1000) < 1, `${rate}: длительность ${durationMs}`);
    const samples = new Int16Array(wav.slice(44));
    let worst = 0;
    samples.forEach((value, i) => { worst = Math.max(worst, Math.abs(value / 32768 - wave(i / 16000))); });
    assert.ok(worst < 0.005, `${rate}: расхождение ${worst}`);
  }
  assert.equal(new PcmCollector(48000).toWav(), null);
});

console.log(failed ? `\nпровалено: ${failed} из ${total}` : `\nвсе ${total} проверок надёжности пройдены`);
process.exitCode = failed ? 1 : 0;
