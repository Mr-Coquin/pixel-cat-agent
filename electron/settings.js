'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');

const { getPreset, deriveProviderId } = require('./agent/providers');
const { writeFileAtomic } = require('./atomic-file');

const DEFAULT_SYSTEM_PROMPT = [
  'Ты — Пиксельный кот, деловой компаньон на рабочем столе пользователя.',
  'Ты отвечаешь кратко и по делу, на языке пользователя.',
  'У тебя есть инструменты для работы с файлами в рабочей папке и для управления позой кота.',
  'Когда задача сделана — вызови set_pet_state с позой celebrate и коротким сообщением о результате.',
  'Когда ждёшь уточнения — поза waiting. Когда ошибка — поза failed.',
].join(' ');

const DEFAULTS = {
  api: {
    // Which provider preset the connection uses; the preset list lives in
    // electron/agent/providers.js — settings only keep the choice.
    provider: 'minimax',
    baseUrl: 'https://api.minimax.io/v1',
    apiKey: '',
    model: 'MiniMax-M3.1-Flash',
    reasoningEffort: 'max',
    maxCompletionTokens: 8192,
    asrModel: 'asr-1.0',
    asrLanguage: '',
    // Speech recognition can go to its own endpoint: a chat provider without
    // /audio/transcriptions still gets dictation through MiniMax, OpenAI or
    // any Whisper-compatible server. Empty means «the same as the chat».
    asrBaseUrl: '',
    asrApiKey: '',
  },
  agent: {
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    workingDir: '',
    maxIterations: 8,
    temperature: 1,
  },
  audio: {
    autoSendTranscript: false,
    silenceMs: 1200,
    minSpeechMs: 500,
    maxSegmentMs: 30000,
    micGain: 1,
  },
  window: {
    alwaysOnTop: true,
    clickThrough: false,
    size: '320x360',
    x: null,
    y: null,
  },
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mergeDeep(base, patch) {
  const out = clone(base);
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object') {
      out[key] = mergeDeep(out[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

class SettingsStore {
  constructor() {
    this.file = path.join(app.getPath('userData'), 'settings.json');
    this.data = clone(DEFAULTS);
    // Encrypted keys that could not be decrypted this time: they are written
    // back untouched, so a hiccup of the system storage does not erase them.
    this.sealedKeys = {};
    this.load();
  }

  load() {
    let raw = null;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      // first run — keep defaults
    }
    try {
      // PowerShell writes a BOM — JSON.parse chokes on it.
      const parsed = JSON.parse(raw === null ? '{}' : raw.replace(/^\uFEFF/, ''));
      this.data = mergeDeep(DEFAULTS, parsed);
      this.data.api.apiKey = this.openKey('apiKey', parsed.api);
      this.data.api.asrApiKey = this.openKey('asrApiKey', parsed.api);
      // Settings written before providers existed carry no `provider` field.
      // The base URL tells which preset they belonged to, so nothing is lost:
      // URL, model, key and ASR options all keep their values.
      if (!parsed.api?.provider) {
        this.data.api.provider = deriveProviderId(parsed.api?.baseUrl);
      }
    } catch (error) {
      // The next save would overwrite the broken file: keep a copy of it.
      console.error(`[settings] settings.json не читается, взяты значения по умолчанию: ${error?.message ?? error}`);
      try {
        fs.copyFileSync(this.file, `${this.file}.broken`);
      } catch {
        // the copy is best-effort
      }
    }
    this.fillWorkingDir();
  }

  /** An empty folder means «Документы», never the folder the program was started from. */
  fillWorkingDir() {
    if (!String(this.data.agent.workingDir ?? '').trim()) {
      this.data.agent.workingDir = app.getPath('documents');
    }
  }

  openKey(name, saved) {
    const stored = saved?.[`${name}Enc`] ?? saved?.[name] ?? '';
    const key = this.decryptKey(stored);
    if (stored && !key) this.sealedKeys[name] = stored;
    return key;
  }

  sealKey(name) {
    return this.encryptKey(this.data.api[name]) || this.sealedKeys[name] || '';
  }

  decryptKey(value) {
    if (!value) return '';
    if (!value.startsWith('enc:')) return value;
    try {
      if (!safeStorage.isEncryptionAvailable()) return '';
      return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'));
    } catch {
      return '';
    }
  }

  encryptKey(value) {
    if (!value) return '';
    try {
      if (!safeStorage.isEncryptionAvailable()) return value;
      return `enc:${safeStorage.encryptString(value).toString('base64')}`;
    } catch {
      return value;
    }
  }

  save() {
    const payload = clone(this.data);
    for (const name of ['apiKey', 'asrApiKey']) {
      payload.api[name] = '';
      payload.api[`${name}Enc`] = this.sealKey(name);
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileAtomic(this.file, JSON.stringify(payload, null, 2));
    } catch (error) {
      console.error(`[settings] настройки не сохранены: ${error?.message ?? error}`);
    }
  }

  get() {
    return clone(this.data);
  }

  set(patch) {
    this.data = mergeDeep(this.data, patch);
    this.fillWorkingDir();
    // A key that was set (or cleared) on purpose replaces the unreadable one.
    for (const name of ['apiKey', 'asrApiKey']) {
      if (patch?.api?.[name] !== undefined) delete this.sealedKeys[name];
    }
    this.save();
    return this.get();
  }

  /** Settings for the renderer: the API key is masked, the raw key stays in main. */
  publicView() {
    const view = this.get();
    const key = view.api.apiKey ?? '';
    // A short key would be shown almost whole by its two ends.
    view.api.apiKey = key.length >= 20 ? `${key.slice(0, 6)}…${key.slice(-4)}` : key && '…';
    view.api.hasKey = Boolean(key);
    // The renderer needs to know whether dictation can work at all — a
    // provider without speech recognition must not offer a dead button.
    const asrKey = view.api.asrApiKey ?? '';
    view.api.asrApiKey = '';
    view.api.asrHasKey = Boolean(asrKey);
    view.api.asrAvailable = Boolean(String(view.api.asrBaseUrl ?? '').trim()) || Boolean(getPreset(view.api.provider).asr);
    return view;
  }
}

module.exports = { SettingsStore, DEFAULTS, DEFAULT_SYSTEM_PROMPT };
