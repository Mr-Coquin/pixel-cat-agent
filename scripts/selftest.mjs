/**
 * Self test for the parts that carry real risk: the file tools must not leave the
 * working folder, the SSE parsers of both provider dialects must assemble tool
 * calls, the provider registry must degrade safely, and the WAV encoder must
 * produce a file the ASR endpoints accept.
 *
 * Run with: node scripts/selftest.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { readFile as readText } from 'node:fs/promises';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const checks = [];
const check = async (name, fn) => {
  try {
    await fn();
    checks.push({ name, ok: true });
  } catch (error) {
    checks.push({ name, ok: false, error });
  }
};

// ---------------------------------------------------------------------------
// Tools: every path stays inside the working folder
// ---------------------------------------------------------------------------
const { createTools } = require('../electron/agent/tools.js');

await check('файловые инструменты не выходят за рабочую папку', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pixel-cat-'));
  await writeFile(join(root, 'a.txt'), 'hello cat');
  await writeFile(join(root, 'sub'), 'ignored');
  const pet = [];
  const tools = createTools({ getRoot: () => root, onPetState: async (state) => pet.push(state) });

  const listed = await tools.execute('list_files', {});
  assert.ok(listed.entries.some((entry) => entry.name === 'a.txt' && entry.type === 'file'));

  const read = await tools.execute('read_file', { path: 'a.txt' });
  assert.match(read.content, /hello cat/);

  await assert.rejects(() => tools.execute('read_file', { path: '../outside.txt' }), /выходит за пределы/);
  await assert.rejects(() => tools.execute('write_file', { path: '../../escape.txt', content: 'x' }), /выходит за пределы/);
  await assert.rejects(() => tools.execute('read_file', { path: process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts' }), /выходит за пределы/);

  // Ссылка внутри папки, ведущая наружу, тоже не пропускает (на Windows без
  // прав на симлинки проверка пропускается).
  const { symlink } = await import('node:fs/promises');
  const outside = await mkdtemp(join(tmpdir(), 'pixel-cat-out-'));
  await writeFile(join(outside, 'secret.txt'), 'secret');
  let linked = true;
  try {
    await symlink(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    linked = false;
  }
  if (linked) {
    await assert.rejects(() => tools.execute('read_file', { path: 'link/secret.txt' }), /выходит за пределы/);
    await assert.rejects(() => tools.execute('write_file', { path: 'link/new.txt', content: 'x' }), /выходит за пределы/);
  }

  const found = await tools.execute('search_files', { query: 'hello', mode: 'content' });
  assert.equal(found.count, 1);
  assert.equal(found.matches[0].path, 'a.txt');
  assert.equal(found.matches[0].line, 1);

  await tools.execute('save_note', { text: 'проверка' });
  assert.match(await readFile(join(root, 'notes.md'), 'utf8'), /проверка/);

  await tools.execute('set_pet_state', { pose: 'celebrate', message: 'готово' });
  assert.equal(pet[0].pose, 'celebrate');
  assert.equal(pet[0].message, 'готово');
});

// ---------------------------------------------------------------------------
// MiniMax client: SSE parsing and tool call assembly
// ---------------------------------------------------------------------------
const { streamChat, normalizeBaseUrl } = require('../electron/agent/minimax.js');

await check('базовый URL нормализуется к /v1', () => {
  assert.equal(normalizeBaseUrl('https://api.minimax.io'), 'https://api.minimax.io/v1');
  assert.equal(normalizeBaseUrl('https://api.minimax.io/v1/'), 'https://api.minimax.io/v1');
  assert.equal(normalizeBaseUrl('https://api.minimax.io/v1/chat/completions'), 'https://api.minimax.io/v1');
});

await check('потоковая выдача собирает текст и вызовы инструментов', async () => {
  const frames = [
    'data: {"choices":[{"delta":{"content":"Привет"}}]}',
    'data: {"choices":[{"delta":{"content":"!"}}]}',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"list_files","arguments":"{\\"path\\":\\"\\"}"}}]},"finish_reason":"tool_calls"}]}',
    'data: [DONE]',
  ].join('\n\n');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
  try {
    const deltas = [];
    const result = await streamChat({
      baseUrl: 'https://api.minimax.io/v1',
      apiKey: 'test-key',
      model: 'MiniMax-M3.1-Flash',
      messages: [{ role: 'user', content: 'привет' }],
      onDelta: (delta) => deltas.push(delta),
    });
    assert.equal(result.content, 'Привет!');
    assert.equal(deltas.filter((d) => d.type === 'text').length, 2);
    assert.equal(result.tool_calls.length, 1);
    assert.equal(result.tool_calls[0].function.name, 'list_files');
    assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { path: '' });
    assert.equal(result.finish_reason, 'tool_calls');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await check('ошибка авторизации превращается в понятное сообщение', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ base_resp: { status_code: 1004, status_msg: 'auth failed' } }), { status: 401 });
  try {
    await assert.rejects(
      () => streamChat({ baseUrl: 'https://api.minimax.io/v1', apiKey: 'bad', model: 'm', messages: [] }),
      /Ключ API отклонён/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await check('новый формат ошибок MiniMax тоже распознаётся', async () => {
  const originalFetch = globalThis.fetch;
  // The live endpoint answers with { type: 'error', error: { message: '... (1004)' } }.
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        type: 'error',
        error: {
          type: 'authorized_error',
          message: "login fail: Please carry the API secret key in the 'Authorization' field of the request header (1004)",
          http_code: '401',
        },
      }),
      { status: 401 },
    );
  try {
    await assert.rejects(
      () => streamChat({ baseUrl: 'https://api.minimax.io/v1', apiKey: 'bad', model: 'm', messages: [] }),
      /Ключ API отклонён/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// OpenAI-compatible client: SSE parsing, split tool arguments, error shapes
// ---------------------------------------------------------------------------
const openai = require('../electron/agent/openai-compat.js');

await check('базовый URL OpenAI-диалекта сохраняет путь и добавляет /v1 только к голому хосту', () => {
  assert.equal(openai.normalizeBaseUrl('https://api.openai.com'), 'https://api.openai.com/v1');
  assert.equal(openai.normalizeBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
  assert.equal(openai.normalizeBaseUrl('http://localhost:8000'), 'http://localhost:8000/v1');
  assert.equal(openai.normalizeBaseUrl('https://proxy.example.com/openai'), 'https://proxy.example.com/openai');
  assert.equal(
    openai.normalizeBaseUrl('http://localhost:8000/v1/chat/completions'),
    'http://localhost:8000/v1',
  );
});

await check('openai-стрим собирает текст, рассуждение и кусочные аргументы вызова', async () => {
  // The frames are built with JSON.stringify: the arguments of the tool call
  // arrive as two pieces that must be concatenated by the client.
  const chunk = (obj) => `data: ${JSON.stringify(obj)}`;
  const frames = [
    chunk({ choices: [{ delta: { reasoning: 'думаю' } }] }),
    chunk({ choices: [{ delta: { role: 'assistant', content: 'Привет' } }] }),
    chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'list_files', arguments: '' } }] } }] }),
    chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] }),
    chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":""}' } }] } }] }),
    chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]',
  ].join('\n\n');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
  try {
    const deltas = [];
    const result = await openai.streamChat({
      baseUrl: 'http://localhost:8000/v1',
      apiKey: 'test-key',
      model: 'gpt-test',
      messages: [{ role: 'user', content: 'привет' }],
      onDelta: (delta) => deltas.push(delta),
    });
    assert.equal(result.content, 'Привет');
    assert.equal(result.reasoning_content, 'думаю', 'рассуждение должно сохраняться в reasoning_content');
    assert.ok(deltas.some((delta) => delta.type === 'reasoning'));
    assert.equal(result.tool_calls.length, 1);
    assert.equal(result.tool_calls[0].function.arguments, '{"path":""}');
    assert.equal(result.finish_reason, 'tool_calls');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await check('ошибка OpenAI-формата превращается в понятное сообщение', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' },
      }),
      { status: 401 },
    );
  try {
    await assert.rejects(
      () => openai.streamChat({ baseUrl: 'http://localhost:8000/v1', apiKey: 'bad', model: 'm', messages: [] }),
      /Ключ API отклонён/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await check('404 на transcriptions означает отсутствие распознавания у endpoint', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('Not Found', { status: 404 });
  try {
    await assert.rejects(
      () => openai.transcribe({ baseUrl: 'http://localhost:8000/v1', apiKey: 'k', wav: Buffer.from('x') }),
      /Распознавание речи недоступно/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Provider registry: presets, defaults, degradation
// ---------------------------------------------------------------------------
const providers = require('../electron/agent/providers.js');

await check('реестр провайдеров: четыре пресета с корректными возможностями', async () => {
  const list = providers.listProviders();
  assert.deepEqual(list.map((preset) => preset.id), ['minimax', 'openai', 'nvidia', 'custom']);
  assert.equal(providers.getPreset('minimax').asr, 'minimax');
  assert.equal(providers.getPreset('openai').asr, 'openai');
  assert.equal(providers.getPreset('nvidia').asr, null, 'у NVIDIA NIM нет распознавания');
  assert.equal(providers.getPreset('custom').asr, 'openai');
  // An unknown provider id degrades to the custom preset, not to a crash.
  assert.equal(providers.getPreset('no-such-provider').id, 'custom');

  const provider = providers.createProvider({ provider: 'openai', apiKey: 'k', maxCompletionTokens: 512 });
  assert.equal(provider.baseUrl, 'https://api.openai.com/v1', 'дефолтный URL пресета');
  assert.equal(provider.model, 'gpt-4o-mini', 'дефолтная модель пресета');
  assert.equal(provider.asrModel, 'whisper-1', 'дефолтная модель распознавания');

  const custom = providers.createProvider({
    provider: 'custom',
    baseUrl: 'http://localhost:9000/v1',
    model: 'my-model',
    apiKey: 'k',
  });
  assert.equal(custom.baseUrl, 'http://localhost:9000/v1');
  assert.equal(custom.model, 'my-model');

  const nvidia = providers.createProvider({ provider: 'nvidia', apiKey: 'k' });
  assert.throws(() => nvidia.transcribe({ wav: Buffer.from('x') }), /Расшифровка речи недоступна/);

  assert.equal(providers.deriveProviderId('https://api.minimax.io/v1'), 'minimax');
  assert.equal(providers.deriveProviderId('https://api.openai.com/v1'), 'openai');
  assert.equal(providers.deriveProviderId('https://integrate.api.nvidia.com/v1'), 'nvidia');
  assert.equal(providers.deriveProviderId('http://127.0.0.1:8731/v1'), 'custom');
  assert.equal(providers.deriveProviderId(''), 'minimax');
});

await check('отдельный адрес распознавания: диктовка работает и у провайдера без ASR', async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.Authorization ?? init?.headers?.authorization });
    return new Response(JSON.stringify({ text: 'привет' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const nvidia = providers.createProvider({
      provider: 'nvidia', apiKey: 'chat-key',
      asrBaseUrl: 'https://asr.example.com/v1', asrApiKey: 'asr-key',
    });
    assert.equal(nvidia.asr, 'openai');
    assert.equal(nvidia.asrModel, 'whisper-1');
    const result = await nvidia.transcribe({ wav: Buffer.from('RIFF') });
    assert.equal(result.text, 'привет');
    assert.match(seen[0].url, /^https:\/\/asr\.example\.com\/v1\/audio\/transcriptions/);
    assert.match(String(seen[0].auth), /asr-key/);
    // без своего ключа берётся основной
    const shared = providers.createProvider({ provider: 'nvidia', apiKey: 'chat-key', asrBaseUrl: 'https://asr.example.com/v1' });
    await shared.transcribe({ wav: Buffer.from('RIFF') });
    assert.match(String(seen[1].auth), /chat-key/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Audio: WAV encoder and resampler
// ---------------------------------------------------------------------------
await check('WAV кодируется в формат 16 кГц моно PCM', async () => {
  const source = await readText(new URL('../renderer/audio.js', import.meta.url), 'utf8');
  const sandbox = { console };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  const { encodeWav, resample } = sandbox.window.CatAudio;

  const samples = new Float32Array(16000).fill(0.5);
  const wav = encodeWav(samples, 16000);
  assert.equal(wav.byteLength, 44 + 32000);
  assert.equal(String.fromCharCode(...new Uint8Array(wav, 0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...new Uint8Array(wav, 8, 4)), 'WAVE');
  assert.equal(new DataView(wav).getUint32(24, true), 16000);

  const downsampled = resample(new Float32Array(48000).fill(0.25), 48000, 16000);
  assert.equal(downsampled.length, 16000);
  assert.ok(Math.abs(downsampled[100] - 0.25) < 0.001);
});

// ---------------------------------------------------------------------------
// Новый художественный комплект (Claude Design): кадры, костюмы, взгляд
// ---------------------------------------------------------------------------
await check('новый арт: 22 позы, 9 наборов, 108 RGBA-кадров 320×320 и метаданные взгляда', async () => {
  const assets = new URL('../renderer/assets/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'));
  const costumeManifest = JSON.parse(await readFile(new URL('costumes/manifest.json', assets), 'utf8'));
  const poses = Object.entries(manifest.poses);
  assert.equal(poses.length, 22);
  const frameFiles = poses.flatMap(([, pose]) => pose.frames.map((name) => `${name}.png`));
  assert.equal(frameFiles.length, 107);
  assert.equal(new Set(frameFiles).size, 107, 'имена кадров должны быть уникальными');
  const costumeIds = Object.keys(costumeManifest.costumes);
  assert.deepEqual(costumeIds, ['hoodie', 'suit', 'sport', 'tank', 'halloween', 'winter', 'pirate', 'wizard']);
  const sets = ['', ...costumeIds.map((id) => `costumes/${id}/`)];
  for (const prefix of sets) {
    for (const file of ['base.png', ...frameFiles]) {
      const data = await readFile(new URL(prefix + file, assets));
      assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${prefix}${file}: не PNG`);
      assert.equal(data.readUInt32BE(16), 320, `${prefix}${file}: ширина`);
      assert.equal(data.readUInt32BE(20), 320, `${prefix}${file}: высота`);
      assert.equal(data[24], 8, `${prefix}${file}: разрядность`);
      assert.equal(data[25], 6, `${prefix}${file}: ожидается RGBA`);
    }
    if (prefix) assert.equal(costumeManifest.costumes[prefix.split('/')[1]].frames, 108);
  }

  for (const [key, pose] of poses) {
    assert.equal(pose.frames.length, pose.durations.length, `${key}: кадры и тайминги`);
    assert.ok(pose.frames.every((frame) => frameFiles.includes(`${frame}.png`)));
    if (pose.role === 'transition') {
      assert.ok(!pose.loop, `${key}: у перехода не должно быть loop`);
    } else {
      assert.ok(['forward', 'pingpong'].includes(pose.loop?.mode), `${key}: loop`);
    }
  }
  assert.equal(manifest.poses.sleep.loop.mode, 'pingpong');
  assert.equal(manifest.poses.stretch.loop.mode, 'pingpong');
  assert.equal(manifest.poses.yawn.loop.mode, 'pingpong');
  assert.deepEqual(manifest.poses.sleep.intro, ['lie-down_0', 'lie-down_1']);
  assert.deepEqual(manifest.poses.sleep.outro, ['wake_0', 'wake_1', 'wake_2']);
  assert.deepEqual(manifest.poses.run_right.outro, ['brake_0']);
  assert.equal(manifest.poses.run_left.outro, undefined, 'после бега влево brake не используется');

  // Взгляд: в idle есть прищур и закрытые глаза; у пирата один глаз под повязкой,
  // поэтому его костюмный якорь помечает patch, а не рисует второй зрачок.
  assert.equal(manifest.poses.idle.eyeFrames.idle_2, null);
  assert.equal(manifest.poses.idle.eyeFrames.idle_1.lid, 'half');
  assert.equal(manifest.poses.idle.eyeFrames.idle_0.lid, undefined);
  assert.equal(manifest.poses.wave.eye, undefined, 'в wave глаза закрыты и оверлей не нужен');
  assert.equal(manifest.poses.idle.costumeEyes.pirate.idle_0.patch, 'x1');
  assert.equal(manifest.poses.idle.costumeEyes.hoodie.idle_0.patch, undefined);
  assert.ok(frameFiles.every((file) => !/^look_/.test(file)), 'старые look_* кадры не входят в комплект');
  const appSource = await readAt('../renderer/app.js');
  assert.match(appSource, /pose\.costumeEyes\?\.\[costume\]/);
  assert.match(appSource, /anchors\.patch === eyeKey/);
  assert.match(appSource, /anchors\.lid === 'half'/);

  async function readAt(relative) {
    return readFile(new URL(relative, import.meta.url), 'utf8');
  }
});

await check('костюмы с головным убором — без наушников (ни одного пикселя оранжевой чашки)', async () => {
  const { decodePng } = await import('./png.mjs');
  const assets = new URL('../renderer/assets/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'));
  const frames = ['base', ...Object.values(manifest.poses).flatMap((pose) => pose.frames)];
  // #EB641A — основной тон корпуса наушников; в шерсти и шапках он не встречается.
  for (const costume of ['halloween', 'winter', 'pirate', 'wizard']) {
    for (const frame of frames) {
      const image = decodePng(await readFile(new URL(`costumes/${costume}/${frame}.png`, assets)));
      for (let i = 0; i < image.data.length; i += 4) {
        const d = image.data;
        if (d[i + 3] && d[i] === 0xeb && d[i + 1] === 0x64 && d[i + 2] === 0x1a) {
          assert.fail(`${costume}/${frame}.png: остался пиксель наушников`);
        }
      }
    }
  }
  // а у базового кота наушники на месте
  const base = decodePng(await readFile(new URL('idle_0.png', assets)));
  let shell = 0;
  for (let i = 0; i < base.data.length; i += 4) {
    if (base.data[i] === 0xeb && base.data[i + 1] === 0x64 && base.data[i + 2] === 0x1a) shell += 1;
  }
  assert.ok(shell > 100, 'у базового кота пропали наушники');
});

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
let failed = 0;
for (const entry of checks) {
  if (entry.ok) {
    console.log(`  ok   ${entry.name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${entry.name}`);
    console.log(`       ${entry.error?.message ?? entry.error}`);
  }
}
console.log(failed ? `\n${failed} проверок провалено` : `\nвсе ${checks.length} проверок пройдены`);
process.exit(failed ? 1 : 0);
