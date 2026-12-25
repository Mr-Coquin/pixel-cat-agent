/**
 * The agent console: chat with the AI agent, API provider settings and the
 * audio capture pipeline. The mascot itself lives in app.js, this file owns
 * the parts that need the Electron bridge.
 */
(function () {
  const cat = window.cat;
  if (!cat) return;

  const $ = (id) => document.getElementById(id);
  const SOURCE_LABELS = {
    mic: 'Микрофон',
    system: 'Системный звук',
    mix: 'Микрофон + системный звук',
  };

  const state = {
    settings: null,
    // The provider presets from the main process: MiniMax, OpenAI, NVIDIA NIM,
    // custom endpoint. Empty until loadProviderPresets() succeeds.
    providers: [],
    sessionId: null,
    running: false,
    requestId: null,
    messages: [],
    transcripts: [],
    audioActive: { mic: false, system: false },
    sourceEnabled: { mic: true, system: true },
    recording: false,
    // What the agent is doing right now: idle · thinking · streaming · tool · error.
    agentState: 'idle',
    agentStateText: '',
    // The question to repeat when the user asks to try again.
    lastQuestion: '',
    // The recording indicator: source, clock and the level bars.
    recStartedAt: 0,
    recSources: [],
    recTimer: null,
    // The connection to the API provider: unknown · ok · err.
    connState: 'unknown',
    // The turn that is running right now: the answer is streamed into it.
    turn: null,
    // The user pressed «Стоп»: the abort is not a failure.
    stopRequested: false,
    // The nodes this file builds on its own.
    ui: {},
  };

  // Requests whose answer this window already renders. The main process
  // broadcasts every answer, and the broadcast may arrive after the next
  // question has started — so the origin is checked against this set and not
  // against the request that happens to be running right now.
  const ownRequests = new Set();

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function formatDuration(ms) {
    const seconds = Math.round((Number(ms) || 0) / 100) / 10;
    return seconds.toFixed(1).replace('.', ',') + ' с';
  }

  /** The clock of the recording indicator: 00:42. */
  function formatClock(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
  }

  /** Seconds with a decimal comma: 4,2. */
  function formatSeconds(seconds) {
    return (Math.round((Number(seconds) || 0) * 10) / 10).toFixed(1).replace('.', ',');
  }

  /** The source of the recording: Микрофон, Системный звук or Оба. */
  function recordingSourceLabel(sources) {
    const list = Array.isArray(sources) ? sources : [];
    if (list.length > 1) return 'Оба';
    if (list[0] === 'system') return 'Системный звук';
    return 'Микрофон';
  }

  const INLINE_PATTERN = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;

  /** Inline marks: `code`, **bold** and *italic*. */
  function inlineNodes(text) {
    const fragment = document.createDocumentFragment();
    const source = String(text ?? '');
    let cursor = 0;
    let match;
    INLINE_PATTERN.lastIndex = 0;
    while ((match = INLINE_PATTERN.exec(source)) !== null) {
      if (match.index > cursor) fragment.append(document.createTextNode(source.slice(cursor, match.index)));
      const token = match[0];
      if (token.startsWith('`')) {
        const code = document.createElement('code');
        code.className = 'md-inline';
        code.textContent = token.slice(1, -1);
        fragment.append(code);
      } else if (token.startsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        fragment.append(strong);
      } else {
        const em = document.createElement('em');
        em.textContent = token.slice(1, -1);
        fragment.append(em);
      }
      cursor = match.index + token.length;
    }
    if (cursor < source.length) fragment.append(document.createTextNode(source.slice(cursor)));
    return fragment;
  }

  /**
   * A small Markdown for the answer: paragraphs, headings, lists, code
   * fences and inline marks. Everything is built as DOM nodes, so the text
   * of the model can never become markup.
   */
  function renderMarkdown(text) {
    const fragment = document.createDocumentFragment();
    const lines = String(text ?? '').split('\n');
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      if (!line.trim()) {
        index += 1;
        continue;
      }
      const fence = /^\s*```(\w*)/.exec(line);
      if (fence) {
        const code = [];
        index += 1;
        while (index < lines.length && !/^\s*```/.test(lines[index])) {
          code.push(lines[index]);
          index += 1;
        }
        index += 1;
        const pre = document.createElement('pre');
        pre.className = 'md-code';
        if (fence[1]) {
          const lang = document.createElement('span');
          lang.className = 'md-code-lang';
          lang.textContent = fence[1];
          pre.append(lang);
        }
        const body = document.createElement('code');
        body.textContent = code.join('\n');
        pre.append(body);
        fragment.append(pre);
        continue;
      }
      const heading = /^\s*(#{1,4})\s+(.*)$/.exec(line);
      if (heading) {
        const node = document.createElement('div');
        node.className = 'md-h md-h' + heading[1].length;
        node.append(inlineNodes(heading[2]));
        fragment.append(node);
        index += 1;
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const list = document.createElement('ul');
        list.className = 'md-list';
        while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
          const item = document.createElement('li');
          item.append(inlineNodes(lines[index].replace(/^\s*[-*+]\s+/, '')));
          list.append(item);
          index += 1;
        }
        fragment.append(list);
        continue;
      }
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const list = document.createElement('ol');
        list.className = 'md-list';
        while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
          const item = document.createElement('li');
          item.append(inlineNodes(lines[index].replace(/^\s*\d+[.)]\s+/, '')));
          list.append(item);
          index += 1;
        }
        fragment.append(list);
        continue;
      }
      const paragraph = document.createElement('p');
      paragraph.className = 'md-p';
      const buffer = [];
      while (
        index < lines.length
        && lines[index].trim()
        && !/^\s*(```|#{1,4}\s|[-*+]\s|\d+[.)]\s)/.test(lines[index])
      ) {
        buffer.push(lines[index]);
        index += 1;
      }
      paragraph.append(inlineNodes(buffer.join('\n')));
      fragment.append(paragraph);
    }
    return fragment;
  }

  // -------------------------------------------------------------------------
  // The nodes this file builds
  //
  // The markup of the page belongs to another worker, so every new piece of
  // the interface is created here: the recording pill, the state of the agent,
  // the error banner, the key field and the «Новые» button.
  // -------------------------------------------------------------------------

  /** A short helper for the nodes below. */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /** The recording pill in the header: a dot, the source and the clock. */
  function buildRecPill() {
    const pill = el('div', 'rec-pill');
    pill.setAttribute('role', 'status');
    pill.setAttribute('aria-live', 'polite');
    const dot = el('span', 'rec-dot');
    dot.setAttribute('aria-hidden', 'true');
    const source = el('span', 'rec-source', 'Микрофон');
    const clock = el('span', 'rec-clock', '00:00');
    pill.append(dot, source, clock);
    pill.hidden = true;
    const actions = document.querySelector('.head-actions');
    if (actions) actions.prepend(pill);
    else document.querySelector('header')?.prepend(pill);
    return { pill, source, clock };
  }

  /** The state of the agent next to its title and the stop button. */
  function buildAgentState() {
    const head = $('agent-panel')?.querySelector('.card-head');
    if (!head) return {};
    // The state, the model and the stop button live together on the right.
    const group = el('div', 'card-head-group');
    const model = $('agent-model');
    if (model) group.append(model);
    const status = el('span', 'pill agent-state', 'Готов');
    status.dataset.state = 'idle';
    group.append(status);
    const stop = el('button', 'stop-button', 'Стоп');
    stop.type = 'button';
    stop.title = 'Остановить агента';
    stop.hidden = true;
    stop.addEventListener('click', () => {
      void stopAgent();
    });
    group.append(stop);
    head.append(group);
    return { status, stop };
  }

  /** The error banner next to the composer with the «Повторить» button. */
  function buildErrorBanner(composer, extraClass) {
    if (!composer) return null;
    const banner = el('div', 'api-error ' + extraClass);
    banner.setAttribute('role', 'alert');
    banner.hidden = true;
    const text = el('span', 'api-error-text');
    const retry = el('button', 'api-error-retry', 'Повторить');
    retry.type = 'button';
    retry.addEventListener('click', () => {
      // The same banner reports a failed question and a settings problem.
      if (banner.dataset.action === 'settings') {
        hideApiError();
        // The mascot window is too small for the dialog: it opens in the panel.
        if (document.body.classList.contains('compact')) void cat.window.openPanel('api');
        else openApiModal();
        return;
      }
      void retryLastQuestion();
    });
    banner.append(text, retry);
    composer.before(banner);
    return banner;
  }

  /** The API key with the eye button and the connection status. */
  function buildKeyField() {
    const input = $('api-key');
    if (!input) return {};
    const wrap = el('div', 'key-field');
    input.before(wrap);
    wrap.append(input);
    const eye = el('button', 'key-eye', 'Показать');
    eye.type = 'button';
    eye.setAttribute('aria-label', 'Показать ключ');
    eye.addEventListener('click', () => {
      const shown = input.type !== 'text';
      input.type = shown ? 'text' : 'password';
      eye.textContent = shown ? 'Скрыть' : 'Показать';
      eye.setAttribute('aria-label', shown ? 'Скрыть ключ' : 'Показать ключ');
    });
    wrap.append(eye);
    const conn = el('span', 'conn-pill', 'Не проверен');
    conn.dataset.state = 'unknown';
    input.closest('.row-item')?.append(conn);
    return { input, eye, conn };
  }

  /**
   * The provider row of the API modal: a select with the presets and a note
   * when the chosen provider has no speech recognition. The modal markup
   * belongs to another worker, so the row is built here and inserted before
   * the base URL field.
   */
  function buildProviderField() {
    const baseRow = $('api-base')?.closest('.row-item');
    if (!baseRow) return {};
    const row = el('div', 'row-item');
    row.append(el('span', null, 'Провайдер'));
    const select = el('select');
    select.id = 'api-provider';
    select.setAttribute('aria-label', 'Провайдер API');
    row.append(select);
    baseRow.before(row);

    // The ASR availability note sits under the recognition rows.
    const note = el('p', 'asr-note');
    note.id = 'asr-note';
    note.hidden = true;
    const langRow = $('api-lang')?.closest('.row-item');
    if (langRow) langRow.after(note);
    return { select, note };
  }

  /** The wrapper around the messages: the «Новые» button floats over it. */
  function buildMessages() {
    const box = $('agent-messages');
    if (!box) return {};
    const wrap = el('div', 'agent-messages-wrap');
    box.before(wrap);
    wrap.append(box);
    const button = el('button', 'new-messages', '↓ Новые');
    button.type = 'button';
    button.hidden = true;
    button.addEventListener('click', () => {
      scrollToBottom();
      button.hidden = true;
    });
    wrap.append(button);
    return { box, button };
  }

  /** Builds every node this file owns. */
  function buildUi() {
    state.ui = {
      rec: buildRecPill(),
      agent: buildAgentState(),
      key: buildKeyField(),
      provider: buildProviderField(),
      messages: buildMessages(),
      // The element of every message: the stream updates it in place.
      nodes: new Map(),
      banners: [
        buildErrorBanner(document.querySelector('footer.composer-dialog'), 'api-error-dialog'),
        buildErrorBanner(document.querySelector('footer.composer-pet'), 'api-error-pet'),
      ].filter(Boolean),
    };
  }

  /** The API error next to the composer: the text and the retry. */
  function showApiError(text, { action = 'retry', hideAfterMs = 0 } = {}) {
    clearTimeout(state.bannerTimer);
    for (const banner of state.ui.banners || []) {
      const label = banner.querySelector('.api-error-text');
      if (label) label.textContent = text;
      banner.dataset.action = action;
      const button = banner.querySelector('.api-error-retry');
      if (button) {
        button.hidden = action === 'none';
        button.textContent = action === 'settings' ? 'Настройки' : 'Повторить';
      }
      banner.hidden = false;
    }
    if (hideAfterMs) state.bannerTimer = setTimeout(hideApiError, hideAfterMs);
  }

  function hideApiError() {
    for (const banner of state.ui.banners || []) banner.hidden = true;
  }

  /** Repeats the question that has failed. */
  async function retryLastQuestion() {
    const question = state.lastQuestion;
    hideApiError();
    if (!question) return;
    // The failed question stays in the feed only once.
    const last = state.messages[state.messages.length - 1];
    if (last && last.role === 'user' && last.text === question) state.messages.pop();
    await sendToAgent(question);
  }

  /** The connection status next to the key. */
  function setConnState(kind, text) {
    state.connState = kind;
    const conn = state.ui.key?.conn;
    if (!conn) return;
    conn.dataset.state = kind;
    conn.textContent = text;
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  /** The preset object behind the current provider selection. */
  function currentPreset() {
    const id = $('api-provider')?.value || state.settings?.api?.provider || 'minimax';
    return state.providers.find((preset) => preset.id === id)
      ?? state.providers.find((preset) => preset.id === 'custom')
      ?? null;
  }

  /** Field placeholders and the availability of the provider-specific rows. */
  function applyProviderUi(preset) {
    if (!preset) return;
    $('api-base').placeholder = preset.baseUrl || 'https://api.example.com/v1';
    $('api-model').placeholder = preset.model || 'модель провайдера';
    $('api-asr').placeholder = preset.asrModel || 'whisper-1';
    const separateAsr = Boolean($('api-asr-base')?.value.trim());
    const asrAvailable = preset.asr !== false || separateAsr;
    for (const id of ['api-asr', 'api-lang']) {
      const field = $(id);
      if (field) field.disabled = !asrAvailable;
    }
    const note = state.ui.provider?.note;
    if (note) {
      note.textContent = asrAvailable
        ? ''
        : 'У этого провайдера нет распознавания речи. Укажите ниже отдельный адрес распознавания (MiniMax, OpenAI или свой Whisper-совместимый) — иначе записи сохранятся в файл без текста.';
      note.hidden = asrAvailable;
    }
    // reasoning_effort is a real parameter only for reasoning-capable presets;
    // sending it elsewhere is a request error.
    const effort = $('api-effort');
    if (effort) effort.disabled = preset.reasoning === false;
  }

  /** Switching the preset fills the form with its defaults; «Свой endpoint» keeps what is typed. */
  function onProviderChange() {
    const preset = currentPreset();
    if (!preset) return;
    if (preset.id !== 'custom') {
      if (preset.baseUrl) $('api-base').value = preset.baseUrl;
      if (preset.model) $('api-model').value = preset.model;
      $('api-asr').value = preset.asrModel || '';
    }
    applyProviderUi(preset);
  }

  /** The presets come from the registry in the main process. */
  async function loadProviderPresets() {
    try {
      state.providers = (await cat.providers?.list?.()) ?? [];
    } catch {
      state.providers = [];
    }
    const select = state.ui.provider?.select;
    if (!select) return;
    select.textContent = '';
    for (const preset of state.providers) {
      const option = document.createElement('option');
      option.value = preset.id;
      option.textContent = preset.label;
      option.title = preset.hint || '';
      select.append(option);
    }
    // Nothing to choose from (an old main process): the row goes away and the
    // rest of the form keeps working as before.
    if (!state.providers.length) select.closest('.row-item')?.setAttribute('hidden', '');
  }

  function fillSettingsForm(settings) {
    const provider = $('api-provider');
    if (provider) provider.value = settings.api.provider || 'minimax';
    $('api-base').value = settings.api.baseUrl ?? '';
    $('api-model').value = settings.api.model ?? '';
    $('api-effort').value = settings.api.reasoningEffort ?? 'max';
    $('api-asr').value = settings.api.asrModel ?? '';
    $('api-lang').value = settings.api.asrLanguage ?? '';
    $('api-asr-base').value = settings.api.asrBaseUrl ?? '';
    $('api-asr-key').value = '';
    $('api-asr-key').placeholder = settings.api.asrHasKey ? 'ключ сохранён — введите новый, чтобы заменить' : 'пусто — основной ключ';
    $('api-root').value = settings.agent.workingDir ?? '';
    $('api-prompt').value = settings.agent.systemPrompt ?? '';
    $('api-iterations').value = String(settings.agent.maxIterations ?? 8);
    $('api-silence').value = String(settings.audio.silenceMs ?? 1200);
    $('agent-model').textContent = settings.api.model || currentPreset()?.label || 'API';
    $('agent-hint').textContent = `Рабочая папка: ${settings.agent.workingDir || '—'}`;
    $('api-status').textContent = settings.api.hasKey ? 'Ключ сохранён' : 'Ключ не задан';
    applyProviderUi(currentPreset());
    syncKeyState(settings);
  }

  /**
   * The settings were changed in any of the windows. The mascot window has to
   * learn about a new key without a restart; a form that is open here keeps
   * what is being typed.
   */
  function onSettingsChanged(view) {
    if (!view?.api) return;
    state.settings = view;
    if ($('api-modal').hidden) fillSettingsForm(view);
    else syncKeyState(view);
    if (!state.messages.length) renderMessages();
  }

  /** What the key and the recognition allow right now. */
  function syncKeyState(settings) {
    // New settings: what the endpoint could not do last time is checked again.
    state.asrMissing = false;
    if (!settings.api.hasKey) setConnState('nokey', 'Ключ не задан');
    else if (state.connState !== 'ok') setConnState('unknown', 'Не проверен');
    if (!state.running && (state.agentState ?? 'idle') === 'idle') setAgentState('idle');
    // The dictation buttons reflect what the provider can transcribe.
    updateAudioUi();
  }

  async function loadSettings() {
    state.settings = await cat.settings.get();
    fillSettingsForm(state.settings);
    return state.settings;
  }

  /**
   * The key from the field goes to the store, where it is kept encrypted.
   * The field is cleared: the key is never shown twice.
   */
  async function saveApiKey() {
    const field = $('api-key');
    const key = field?.value.trim() ?? '';
    if (!key) return false;
    await cat.settings.setApiKey(key);
    field.value = '';
    state.settings = await cat.settings.get();
    return true;
  }

  async function saveSettings() {
    const patch = {
      api: {
        provider: $('api-provider')?.value || 'minimax',
        baseUrl: $('api-base').value.trim(),
        model: $('api-model').value.trim(),
        reasoningEffort: $('api-effort').value,
        // An empty model falls back to the preset default in the main
        // process — 'asr-1.0' must not leak into an OpenAI provider.
        asrModel: $('api-asr').value.trim(),
        asrLanguage: $('api-lang').value.trim(),
        asrBaseUrl: $('api-asr-base').value.trim(),
        ...($('api-asr-key').value.trim() ? { asrApiKey: $('api-asr-key').value.trim() } : {}),
      },
      agent: {
        workingDir: $('api-root').value.trim(),
        systemPrompt: $('api-prompt').value.trim(),
        maxIterations: Math.max(1, Number($('api-iterations').value) || 8),
      },
      audio: {
        silenceMs: Math.max(200, Number($('api-silence').value) || 1200),
      },
    };
    // The key is saved together with the rest: «Сохранить» must be enough
    // for the agent to start.
    await saveApiKey();
    state.settings = await cat.settings.set(patch);
    fillSettingsForm(state.settings);
    $('api-status').textContent = 'Сохранено';
    return state.settings;
  }

  async function testConnection() {
    const status = $('api-status');
    status.textContent = 'Проверяю…';
    setConnState('unknown', 'Проверяю…');
    try {
      // saveSettings() keeps the key from the field.
      await saveSettings();
      const result = await cat.api.test();
      status.textContent = `ОК: ${result.models.length} моделей (${result.baseUrl})`;
      setConnState('ok', 'Подключено');
    } catch (error) {
      status.textContent = `Ошибка: ${String(error?.message ?? error)}`;
      setConnState('err', 'Ошибка подключения');
    }
  }

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------

  /** The user pressed «Стоп»: the abort is not a failure. */
  function isAbortError(error) {
    const raw = String(error?.message ?? error ?? '');
    return /abort/i.test(raw);
  }

  /** «Стоп»: the agent is interrupted on purpose. */
  async function stopAgent() {
    if (!state.requestId) return false;
    state.stopRequested = true;
    try {
      return await cat.agent.stop(state.requestId);
    } catch {
      return false;
    }
  }

  /** Unwraps the Electron IPC noise so the user reads the actual reason. */
  function friendlyError(error) {
    const raw = String(error?.message ?? error ?? '').trim();
    const clean = raw
      .replace(/^Error invoking remote method '[^']+':\s*/, '')
      .replace(/^(?:ApiError|MiniMaxError):\s*/, '')
      .trim();
    if (!clean) return 'неизвестная ошибка';
    if (isAbortError(clean)) return 'Ответ остановлен.';
    if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network|terminated/i.test(clean)) {
      return 'Не удалось соединиться с API — проверьте базовый URL и сеть.';
    }
    if (/Ключ API отклонён/i.test(clean)) {
      return `${clean} — откройте «Настройки API» и вставьте ключ заново.`;
    }
    return clean;
  }

  /** A tool result is JSON — show what it meant instead of the raw payload. */
  function summarizeTool(name, content) {
    let data = null;
    try {
      data = JSON.parse(content);
    } catch {
      data = null;
    }
    if (data && typeof data === 'object') {
      if (data.error) return `ошибка: ${data.error}`;
      if (name === 'list_files') return `${data.entries?.length ?? 0} элементов в папке`;
      if (name === 'read_file') return `${data.path} — ${data.lines ?? '?'} строк`;
      if (name === 'write_file') return `${data.path} — записан`;
      if (name === 'search_files') return `найдено совпадений: ${data.count ?? 0}`;
      if (name === 'save_note') return 'заметка сохранена в notes.md';
      if (name === 'set_pet_state') return `поза: ${data.pose ?? '—'}`;
    }
    return String(content ?? '').slice(0, 120);
  }

  /** The feed is close to the bottom: the answer keeps it in sight. */
  function isNearBottom(box) {
    return box.scrollHeight - box.scrollTop - box.clientHeight <= 48;
  }

  function scrollToBottom() {
    const box = state.ui.messages?.box || $('agent-messages');
    if (box) box.scrollTop = box.scrollHeight;
  }

  /** The «Новые» button appears when the user scrolled up. */
  function updateNewButton() {
    const button = state.ui.messages?.button;
    const box = state.ui.messages?.box;
    if (!button || !box) return;
    button.hidden = isNearBottom(box);
  }

  /** The summary of the reasoning block: «Думал 4,2 с». */
  function reasoningSummaryText(message) {
    return message.reasoningMs
      ? 'Думал ' + formatSeconds(message.reasoningMs / 1000) + ' с'
      : 'Думал';
  }

  /** The reasoning of the model: a collapsed block with the time it took. */
  function reasoningNode(message) {
    const details = el('details', 'agent-reasoning');
    details.append(el('summary', 'agent-reasoning-summary', reasoningSummaryText(message)));
    details.append(el('div', 'agent-reasoning-body', message.reasoning));
    return details;
  }

  /** The element of one message in the feed. */
  function buildMessageElement(message) {
    const element = document.createElement('div');
    element.className = 'agent-msg role-' + message.role;
    if (message.role === 'tool') {
      element.textContent = '⚙ ' + message.name + ': ' + summarizeTool(message.name, message.text);
    } else if (message.role === 'assistant') {
      if (message.reasoning) element.append(reasoningNode(message));
      const content = el('div', 'agent-md');
      content.append(renderMarkdown(message.text));
      element.append(content);
      element.append(el('span', 'caret', '▍'));
    } else {
      element.textContent = message.text;
    }
    return element;
  }

  /**
   * Updates a message where it already stands: the open «Думал» block and the
   * scroll of the feed stay as they are.
   */
  function updateMessageElement(element, message) {
    if (message.role === 'assistant') {
      let details = element.querySelector('.agent-reasoning');
      if (message.reasoning && !details) {
        details = reasoningNode(message);
        element.prepend(details);
      } else if (!message.reasoning && details) {
        details.remove();
        details = null;
      }
      if (details) {
        const summary = details.querySelector('.agent-reasoning-summary');
        const body = details.querySelector('.agent-reasoning-body');
        if (summary) summary.textContent = reasoningSummaryText(message);
        if (body && body.textContent !== message.reasoning) body.textContent = message.reasoning;
      }
      const content = element.querySelector('.agent-md');
      if (content) content.replaceChildren(renderMarkdown(message.text));
      const caret = element.querySelector('.caret');
      if (caret) caret.hidden = !(state.running && state.agentState === 'streaming');
    } else if (message.role === 'tool') {
      element.textContent = '⚙ ' + message.name + ': ' + summarizeTool(message.name, message.text);
    } else {
      element.textContent = message.text;
    }
  }

  /** The empty state: the onboarding without a key and the hints. */
  function emptyState() {
    const block = el('div', 'empty-state');
    if (state.settings && !state.settings.api.hasKey) {
      block.append(el('h3', 'empty-title', 'Подключите API'));
      block.append(el('p', 'empty-text', 'Выберите провайдера и добавьте ключ API — и кот ответит, прочитает файлы и поработает с вашей папкой.'));
      const button = el('button', 'empty-action', 'Открыть настройки');
      button.type = 'button';
      button.addEventListener('click', openApiModal);
      block.append(button);
      return block;
    }
    block.append(el('h3', 'empty-title', 'Спросите что-нибудь'));
    block.append(el('p', 'empty-text', 'Кот ответит через подключённый API и поработает с файлами в рабочей папке.'));
    const hints = el('div', 'empty-hints');
    for (const hint of ['Что лежит в рабочей папке?', 'Найди отчёт.md', 'Собери список файлов']) {
      const button = el('button', 'empty-hint', hint);
      button.type = 'button';
      button.addEventListener('click', () => {
        const input = $('cmd');
        if (!input) return;
        input.value = hint;
        input.focus();
      });
      hints.append(button);
    }
    block.append(hints);
    return block;
  }

  function renderMessages() {
    const box = $('agent-messages');
    if (!box) return;
    const stick = isNearBottom(box);
    // The open «Думал» block survives the rebuild of the feed.
    const open = new Set();
    for (const [message, element] of state.ui.nodes ?? []) {
      if (element.querySelector('.agent-reasoning')?.open) open.add(message);
    }
    box.textContent = '';
    state.ui.nodes = new Map();
    if (!state.messages.length) {
      box.append(emptyState());
      updateNewButton();
      return;
    }
    for (const message of state.messages) {
      const element = buildMessageElement(message);
      if (open.has(message)) {
        const details = element.querySelector('.agent-reasoning');
        if (details) details.open = true;
      }
      state.ui.nodes.set(message, element);
      box.append(element);
    }
    if (stick) scrollToBottom();
    updateNewButton();
  }

  /** How often a streaming answer is redrawn. */
  const PAINT_MS = 60;

  /**
   * Updates one message in place — the feed is not rebuilt on every token, and
   * the chunks that come faster than PAINT_MS are drawn together.
   */
  function refreshMessage(message, force = false) {
    const wait = PAINT_MS - (Date.now() - (message.paintedAt ?? 0));
    if (!force && wait > 0) {
      // A fast stream never pauses, so the skipped chunks need their own paint.
      message.paintTimer ??= setTimeout(() => refreshMessage(message, true), wait);
      return;
    }
    clearTimeout(message.paintTimer);
    message.paintTimer = null;
    message.paintedAt = Date.now();
    const element = state.ui.nodes?.get(message);
    if (!element) return;
    const box = state.ui.messages?.box;
    // Measured before the update: a tall new paragraph must not look like the
    // user has scrolled up.
    const stick = Boolean(box) && isNearBottom(box);
    updateMessageElement(element, message);
    if (stick) scrollToBottom();
  }

  function pushMessage(role, text, name) {
    const message = { role, text, name };
    state.messages.push(message);
    const box = $('agent-messages');
    // The feed is on the screen already: only the new message is added.
    if (!box || state.messages.length < 2 || state.ui.nodes.size !== state.messages.length - 1) {
      renderMessages();
      return;
    }
    const stick = isNearBottom(box);
    const element = buildMessageElement(message);
    state.ui.nodes.set(message, element);
    box.append(element);
    if (stick) scrollToBottom();
    updateNewButton();
  }

  /** A tool call is a card: the name, the arguments and the status. */
  function showTool(name, status, toolState, args, callId) {
    const strip = $('agent-tools');
    if (!strip) return;
    strip.hidden = false;
    const key = String(callId || name);
    let card = strip.querySelector('[data-call="' + CSS.escape(key) + '"]');
    if (!card) {
      card = el('div', 'tool-card');
      card.dataset.call = key;
      const head = el('div', 'tool-card-head');
      const spinner = el('span', 'tool-spinner');
      spinner.setAttribute('aria-hidden', 'true');
      const icon = el('span', 'tool-icon', '⚙');
      icon.setAttribute('aria-hidden', 'true');
      head.append(spinner, icon, el('span', 'tool-name', name));
      head.append(el('span', 'tool-status', status));
      card.append(head);
      if (args !== undefined && args !== null) {
        const details = el('details', 'tool-args');
        details.append(el('summary', 'tool-args-summary', 'Аргументы'));
        const body = el('pre', 'tool-args-body');
        body.textContent = typeof args === 'string' ? args : JSON.stringify(args, null, 2);
        details.append(body);
        card.append(details);
      }
      strip.append(card);
    } else {
      const label = card.querySelector('.tool-status');
      if (label) label.textContent = status;
    }
    card.dataset.state = toolState;
  }

  const AGENT_STATES = {
    idle: { text: 'Готов', tone: 'idle' },
    thinking: { text: 'Думает…', tone: 'info' },
    streaming: { text: 'Пишет ответ…', tone: 'accent' },
    tool: { text: 'Вызывает инструмент', tone: 'info' },
    error: { text: 'Ошибка', tone: 'err' },
  };

  /** What the agent is doing right now. */
  function setAgentState(name, text) {
    state.agentState = name;
    state.agentStateText = text || '';
    const status = state.ui.agent?.status;
    if (!status) return;
    const spec = AGENT_STATES[name] || AGENT_STATES.idle;
    // Without a key the agent is not «ready»: say so instead of a calm «Готов».
    const noKey = name === 'idle' && !state.agentStateText && state.connState === 'nokey';
    status.textContent = state.agentStateText || (noKey ? 'Нет ключа' : spec.text);
    status.dataset.state = spec.tone;
  }

  /**
   * The icon of the cat's send button: the arrow lives in the markup, the
   * script only swaps it for the stop square.
   */
  function updatePetSendIcon(button, running) {
    const icon = button.querySelector('svg');
    if (!icon) {
      button.textContent = running ? '■' : '→';
      return;
    }
    let square = button.querySelector('.send-stop');
    if (!square) {
      square = el('span', 'send-stop', '■');
      button.append(square);
    }
    // An SVG element has no `hidden` property — the attribute is set.
    if (running) icon.setAttribute('hidden', '');
    else icon.removeAttribute('hidden');
    square.hidden = !running;
  }

  /** While the agent works, the send button turns into a stop button. */
  function updateSendButton() {
    for (const id of ['send', 'send-pet']) {
      const button = $(id);
      if (!button) continue;
      const running = state.running;
      if (id === 'send-pet' && button.querySelector('svg')) {
        updatePetSendIcon(button, running);
      } else {
        button.textContent = running ? 'Стоп' : 'Отправить';
      }
      button.dataset.running = String(running);
      button.title = running ? 'Остановить агента' : 'Отправить';
      button.setAttribute('aria-label', running ? 'Остановить агента' : 'Отправить');
    }
    const stop = state.ui.agent?.stop;
    if (stop) stop.hidden = !state.running;
  }

  /** The placeholders of the list while it loads. */
  function renderSessionSkeletons() {
    const list = $('agent-sessions');
    if (!list) return;
    list.textContent = '';
    for (let index = 0; index < 3; index += 1) {
      const row = el('div', 'skeleton-row');
      row.append(el('span', 'skeleton-line wide'));
      row.append(el('span', 'skeleton-line'));
      list.append(row);
    }
  }

  /** All saved dialogs, the newest first. */
  async function renderSessions() {
    const list = $('agent-sessions');
    if (!list) return;
    renderSessionSkeletons();
    let sessions = [];
    try {
      sessions = await cat.agent.sessions();
    } catch {
      sessions = [];
    }
    list.textContent = '';
    if (!sessions.length) {
      const empty = document.createElement('p');
      empty.className = 'agent-empty';
      empty.textContent = 'Пока нет диалогов';
      list.append(empty);
      return;
    }
    for (const session of sessions) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'session-item';
      if (session.id === state.sessionId) item.dataset.current = 'true';
      const title = document.createElement('span');
      title.className = 'session-title';
      title.textContent = session.title || 'Диалог';
      const meta = document.createElement('span');
      meta.className = 'session-meta';
      meta.textContent = `${session.messageCount} сообщ.`;
      item.append(title, meta);

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'session-delete';
      remove.textContent = '×';
      remove.title = 'Удалить диалог';
      remove.setAttribute('aria-label', `Удалить диалог: ${session.title || 'Диалог'}`);
      remove.addEventListener('click', async (event) => {
        event.stopPropagation();
        await cat.agent.reset(session.id);
        if (state.sessionId === session.id) await newSession();
        await renderSessions();
      });
      item.append(remove);

      item.addEventListener('click', () => void loadSession(session.id));
      list.append(item);
    }
  }

  /** Opens a saved dialog and shows its history. */
  async function loadSession(sessionId) {
    state.sessionId = sessionId;
    let history = [];
    try {
      history = await cat.agent.history(sessionId);
    } catch {
      history = [];
    }
    // Another dialog was opened while this one was loading.
    if (state.sessionId !== sessionId) return;
    state.messages = history.map((message) => {
      if (message.role === 'tool') {
        return { role: 'tool', name: message.name ?? 'инструмент', text: message.content ?? '' };
      }
      if (message.role === 'assistant') {
        const calls = (message.tool_calls ?? []).map((call) => call.function?.name).filter(Boolean);
        const text = calls.length
          ? `${message.content ?? ''}\n⚙ ${calls.join(', ')}`.trim()
          : (message.content ?? '');
        return { role: 'assistant', text, reasoning: message.reasoning_content ?? '' };
      }
      return { role: message.role, text: message.content ?? '' };
    });
    renderMessages();
    await renderSessions();
  }

  /**
   * The events of the agent come through one channel. The reply to the run can
   * overtake the last chunks of the stream, so the answer is collected here:
   * the tail of the stream must not get lost behind that reply.
   */
  function handleAgentEvent(event) {
    const turn = state.turn;
    if (!turn) return;
    // Another dialog of this window has its own session.
    if (event.sessionId && turn.sessionId && event.sessionId !== turn.sessionId) return;
    turn.lastEventAt = Date.now();
    // The tail of the stream can arrive after the turn is over: the answer is
    // still updated, but the state of the agent is already «Готов».
    if (event.type === 'text.delta') {
      if (!turn.reasoningEndedAt && turn.reasoningStartedAt) turn.reasoningEndedAt = Date.now();
      if (!turn.textFromResult) turn.assistant.text += event.text ?? '';
      if (!turn.settled) setAgentState('streaming');
      refreshMessage(turn.assistant);
    } else if (event.type === 'reasoning.delta') {
      if (!turn.reasoningStartedAt) turn.reasoningStartedAt = Date.now();
      turn.assistant.reasoning += event.text ?? '';
      // A chunk of the reasoning that arrives after the turn is over still
      // belongs to the answer.
      if (turn.settled && turn.reasoningStartedAt) {
        turn.assistant.reasoningMs = (turn.reasoningEndedAt || Date.now()) - turn.reasoningStartedAt;
      }
      if (!turn.settled) setAgentState('thinking');
      refreshMessage(turn.assistant);
    } else if (event.type === 'tool.start') {
      // The text before and after a tool call are two separate thoughts: keep
      // them as paragraphs instead of gluing «папку.Готово».
      if (!turn.textFromResult && turn.assistant.text && !/\n\s*$/.test(turn.assistant.text)) {
        turn.assistant.text += '\n\n';
        refreshMessage(turn.assistant, true);
      }
      showTool(event.name, 'работает…', 'running', event.args, event.callId);
      if (!turn.settled) setAgentState('tool', 'Вызывает ' + event.name);
    } else if (event.type === 'tool.end') {
      showTool(
        event.name,
        event.ok ? 'готово' : `ошибка: ${event.error ?? ''}`,
        event.ok ? 'ok' : 'error',
        null,
        event.callId,
      );
      if (!turn.settled) setAgentState('tool', 'Вызывает ' + event.name);
    } else if (event.type === 'notice') {
      pushMessage('notice', event.text);
    }
  }

  /**
   * A task of the event loop: the timers of a hidden window are throttled to
   * a minute, these are not.
   */
  function nextTask() {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(0);
    });
  }

  /**
   * The reply to the run can arrive before the last chunks of the stream: the
   * queued events are let through before the turn is closed.
   */
  async function waitForStreamTail(turn) {
    for (let step = 0; step < 5; step += 1) {
      await nextTask();
      if (Date.now() - turn.lastEventAt >= 60) return;
    }
  }

  async function sendToAgent(text) {
    const value = String(text ?? '').trim();
    if (!value || state.running) return;
    // Without a key the request is bound to fail: no empty chat is created,
    // the question is kept and the user goes straight to the settings.
    if (state.connState === 'nokey') {
      if (document.body.classList.contains('compact')) {
        showApiError('Сначала укажите ключ API.', { action: 'settings' });
      } else {
        const input = $('cmd');
        if (input && !input.value.trim()) input.value = value;
        openApiModal();
        $('api-key')?.focus();
      }
      return;
    }
    state.lastQuestion = value;
    state.stopRequested = false;
    hideApiError();
    // The dialog is created on the first message, so an empty app does not
    // leave a trail of empty chats behind.
    if (!state.sessionId) {
      const created = await cat.agent.newSession();
      state.sessionId = created.sessionId;
    }
    pushMessage('user', value);
    // The strip shows the tools of the current question only.
    const strip = $('agent-tools');
    if (strip) {
      strip.textContent = '';
      strip.hidden = true;
    }
    state.running = true;
    state.requestId = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    ownRequests.add(state.requestId);
    updateSendButton();
    setAgentState('thinking');

    const assistant = { role: 'assistant', text: '', reasoning: '', reasoningMs: 0 };
    const turn = {
      requestId: state.requestId,
      sessionId: state.sessionId,
      assistant,
      // The thinking lasts from the first piece of the reasoning to the first
      // piece of the answer.
      reasoningStartedAt: 0,
      reasoningEndedAt: 0,
      lastEventAt: Date.now(),
      // The answer was taken from the result: the late chunks are ignored.
      textFromResult: false,
      // The run is over, but the tail of the stream may still arrive.
      settled: false,
    };
    state.turn = turn;
    state.messages.push(assistant);
    renderMessages();

    try {
      // The stream of the answer comes through `cat.agent.onEvent`: the
      // callback of the run is not used, its tail can get lost behind the
      // reply to the request.
      const result = await cat.agent.run({
        text: value,
        requestId: state.requestId,
        sessionId: state.sessionId,
      });
      await waitForStreamTail(turn);
      if (!turn.assistant.text && result?.text) {
        // The answer came without a stream — it is taken from the result.
        turn.assistant.text = result.text;
        turn.textFromResult = true;
      }
      if (!turn.assistant.text) turn.assistant.text = '(агент не ответил)';
      if (turn.reasoningStartedAt) {
        turn.assistant.reasoningMs = (turn.reasoningEndedAt || Date.now()) - turn.reasoningStartedAt;
      }
      refreshMessage(turn.assistant, true);
      setAgentState('idle');
    } catch (error) {
      // A partial answer stays in the feed, an empty one leaves it.
      const index = state.messages.indexOf(turn.assistant);
      if (index >= 0 && !turn.assistant.text && !turn.assistant.reasoning) {
        state.messages.splice(index, 1);
      }
      if (state.stopRequested || isAbortError(error)) {
        // «Стоп» is not a failure: the answer stays, the banner does not show.
        setAgentState('idle');
      } else {
        showApiError(friendlyError(error));
        setAgentState('error', 'Ошибка');
      }
      renderMessages();
    } finally {
      turn.settled = true;
      state.running = false;
      updateSendButton();
      // The caret of the stream goes away with the last update.
      refreshMessage(turn.assistant, true);
      void renderSessions();
    }
  }

  /**
   * A new dialog appears with the first message: the chat is not saved until
   * there is something in it, so empty chats never pile up.
   */
  async function newSession() {
    state.sessionId = null;
    state.messages = [];
    state.lastQuestion = '';
    if (state.turn) state.turn.settled = true;
    state.turn = null;
    hideApiError();
    setAgentState('idle');
    renderMessages();
    $('agent-tools').hidden = true;
    $('agent-tools').textContent = '';
    await renderSessions();
  }

  // --- The cat's own life --------------------------------------------------
  // The background poses are chosen in app.js: it knows the manifest, the
  // weights and the cooldowns, and it shares the slot between both windows.
  // The panel only reads the state of the host and writes no pose here.

  // -------------------------------------------------------------------------
  // Audio
  // -------------------------------------------------------------------------

  /** The recording indicator: the pill in the header and the clock. */
  function startRecIndicator(sources) {
    state.recStartedAt = Date.now();
    const list = Array.isArray(sources) ? sources.filter(Boolean) : [];
    state.recSources = list.length
      ? list
      : Object.keys(state.sourceEnabled).filter((name) => state.sourceEnabled[name]);
    const rec = state.ui.rec;
    if (rec) {
      rec.pill.hidden = false;
      rec.source.textContent = recordingSourceLabel(state.recSources);
    }
    if (state.recTimer) clearInterval(state.recTimer);
    state.recTimer = setInterval(tickRecClock, 250);
    tickRecClock();
  }

  /** The recording is over: the pill goes out. */
  function stopRecIndicator() {
    if (state.recTimer) {
      clearInterval(state.recTimer);
      state.recTimer = null;
    }
    state.recStartedAt = 0;
    const rec = state.ui.rec;
    if (rec) rec.pill.hidden = true;
  }

  /** The clock of the recording: 00:42 in the pill and in the sound panel. */
  function tickRecClock() {
    const clock = formatClock(Date.now() - state.recStartedAt);
    const rec = state.ui.rec;
    if (rec) rec.clock.textContent = clock;
    const audioState = $('audio-state');
    if (audioState && state.recording) audioState.textContent = 'Запись ' + clock;
  }

  const audio = new window.CatAudio.AudioManager({
    onLevel: (source, level) => {
      const fill = $(`meter-${source}`);
      if (!fill) return;
      const percent = Math.min(100, Math.round(Math.sqrt(Math.max(0, level)) * 140));
      fill.style.width = `${percent}%`;
      // The level of the meter: quiet, loud, too loud.
      const track = fill.closest('.meter');
      if (track) track.dataset.level = percent >= 85 ? 'err' : percent >= 60 ? 'warn' : 'ok';
    },
    onSession: (source, wav, durationMs) => {
      void handleRecording(source, wav, durationMs);
    },
    onError: (source, message) => {
      pushMessage('error', `${SOURCE_LABELS[source] ?? source}: ${message}`);
      updateAudioUi();
    },
    onState: () => updateAudioUi(),
    onRecording: (recording, sources) => {
      state.recording = recording;
      if (recording) startRecIndicator(sources);
      else stopRecIndicator();
      updateAudioUi();
    },
  });

  /** One recording session is one mixed file and one entry in the list. */
  async function handleRecording(source, wav, durationMs) {
    const entry = {
      id: `t-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      source,
      text: '',
      durationMs,
      at: Date.now(),
      file: null,
    };
    state.transcripts.unshift(entry);
    renderTranscripts();

    try {
      const base64 = arrayBufferToBase64(wav);
      // First to disk: the recording must survive even if recognition fails.
      try {
        entry.file = await cat.audio.save({ source, wav: base64 });
      } catch (error) {
        entry.fileError = friendlyError(error);
      }
      renderTranscripts();

      const result = entry.file
        ? await cat.audio.transcribeFile(entry.file.path)
        : await cat.audio.transcribe({ source, wav: base64 });
      entry.text = result.text || '(пусто)';
    } catch (error) {
      entry.text = `Ошибка: ${friendlyError(error)}`;
    }
    renderTranscripts();

    // The recording is transcribed on its own; sending it to the agent is a
    // deliberate click on «Агенту» next to the file.
  }
  function renderTranscripts() {
    const box = $('transcripts');
    box.textContent = '';
    if (!state.transcripts.length) {
      const empty = document.createElement('p');
      empty.className = 'agent-empty';
      empty.textContent = 'Здесь появятся расшифровки.';
      box.append(empty);
      return;
    }
    for (const entry of state.transcripts) {
      const element = document.createElement('div');
      element.className = 'transcript';

      const head = document.createElement('div');
      head.className = 'transcript-head';
      const parts = [SOURCE_LABELS[entry.source] ?? entry.source, formatDuration(entry.durationMs)];
      if (entry.file) parts.push(entry.file.name);
      head.textContent = parts.join(' · ');

      const body = document.createElement('div');
      body.className = 'transcript-text';
      body.textContent = entry.text || (entry.file ? 'распознаю…' : 'сохранено');

      element.append(head, body);

      const actions = document.createElement('div');
      actions.className = 'transcript-actions';
      if (entry.file) {
        const reveal = document.createElement('button');
        reveal.type = 'button';
        reveal.className = 'transcript-send';
        reveal.textContent = 'Файл';
        reveal.title = entry.file.path;
        reveal.addEventListener('click', () => void cat.app.reveal(entry.file.path));
        actions.append(reveal);

        // Transcribe the saved file again — handy when the key was missing.
        const again = document.createElement('button');
        again.type = 'button';
        again.className = 'transcript-send';
        again.textContent = 'Транскрибировать';
        again.addEventListener('click', async () => {
          again.disabled = true;
          again.textContent = 'Распознаю…';
          try {
            const result = await cat.audio.transcribeFile(entry.file.path);
            entry.text = result.text || '(пусто)';
          } catch (error) {
            entry.text = `Ошибка: ${friendlyError(error)}`;
          }
          again.disabled = false;
          again.textContent = 'Транскрибировать';
          renderTranscripts();
        });
        actions.append(again);
      }
      if (entry.text && !entry.text.startsWith('Ошибка') && !entry.text.startsWith('(')) {
        const send = document.createElement('button');
        send.type = 'button';
        send.className = 'transcript-send';
        send.textContent = 'Агенту';
        send.addEventListener('click', () => void sendToAgent(entry.text));
        actions.append(send);
      }
      if (actions.childElementCount) element.append(actions);
      box.append(element);
    }
  }

  function updateAudioUi() {
    const recording = Boolean(state.recording);
    $('audio-state').textContent = recording
      ? 'Запись ' + formatClock(Date.now() - state.recStartedAt)
      : 'Выключено';

    const toggle = $('record-toggle');
    if (toggle) {
      // The button keeps its round shape: the label inside changes, the whole
      // content is never replaced.
      const label = toggle.querySelector('.record-label');
      if (label) label.textContent = recording ? 'Стоп' : 'Запись';
      toggle.setAttribute('aria-pressed', String(recording));
      toggle.dataset.running = String(recording);
      toggle.title = recording
        ? 'Остановить запись'
        : 'Микрофон и системный звук одним файлом';
    }

    for (const source of ['mic', 'system']) {
      const button = $(`${source}-toggle`);
      if (!button) continue;
      const on = Boolean(state.sourceEnabled[source]);
      button.textContent = on ? 'Вкл' : 'Выкл';
      button.setAttribute('aria-pressed', String(on));
      button.dataset.on = String(on);
    }

    for (const id of ['mic', 'mic-pet']) {
      const button = $(id);
      if (!button) continue;
      // A provider without speech recognition keeps the button, but its state
      // says so up front — the click explains instead of failing silently.
      const asrOff = state.settings?.api?.asrAvailable === false || state.asrMissing;
      button.dataset.asr = asrOff ? 'off' : 'on';
      button.classList.toggle('recording', Boolean(audio.dictating));
      button.setAttribute('aria-pressed', String(Boolean(audio.dictating)));
      button.title = asrOff
        ? 'Надиктовать недоступно: у выбранного провайдера нет распознавания речи'
        : 'Надиктовать — текст подставится в поле';
    }
  }

  /** Starts or stops the session; the sources can be switched off on the way. */
  async function toggleRecording() {
    if (state.recording) {
      await audio.stopRecording();
      state.recording = false;
    } else {
      const enabled = Object.entries(state.sourceEnabled)
        .filter(([, on]) => on)
        .map(([name]) => name);
      if (!enabled.length) {
        pushMessage('error', 'Нечего записывать: включите микрофон или системный звук.');
        return false;
      }
      await audio.startRecording(enabled);
      state.recording = audio.isRecording;
    }
    updateAudioUi();
    return state.recording;
  }

  /** Switches one source on or off — also while the recording goes on. */
  function toggleSource(source) {
    const next = !state.sourceEnabled[source];
    state.sourceEnabled[source] = next;
    if (state.recording) audio.setSourceEnabled(source, next);
    updateAudioUi();
    return next;
  }

  /**
   * A dictation problem is shown where the user looks: next to the composer
   * (the only visible place in the mascot window) and in the feed.
   */
  function dictationError(text, { short = text, action = 'none' } = {}) {
    // The mascot window is small: a short line there, the full one in the feed.
    const compact = document.body.classList.contains('compact');
    showApiError(compact ? short : text, { action, hideAfterMs: 12000 });
    pushMessage('error', text);
  }

  /** Dictation for the composer: the microphone alone, the text lands in the field. */
  async function dictateInto(inputId, button) {
    const input = $(inputId);
    if (state.settings?.api?.asrAvailable === false || state.asrMissing) {
      dictationError(
        'Диктовка недоступна: у провайдера нет распознавания речи. В «Настройках API» укажите «Адрес распознавания» (например, https://api.openai.com/v1 или https://api.minimax.io/v1) и ключ к нему.',
        { short: 'Нет распознавания речи у провайдера — нужен «Адрес распознавания» в настройках API.', action: 'settings' },
      );
      return;
    }
    hideApiError();
    const placeholder = input?.placeholder ?? '';
    button?.classList.add('recording');
    button?.setAttribute('aria-pressed', 'true');
    if (input) input.placeholder = 'Говорите… нажмите 🎤 ещё раз, чтобы закончить';
    try {
      const recording = await audio.dictate({ maxMs: 20000 });
      button?.classList.remove('recording');
      if (!recording?.wav) {
        dictationError('Диктовка: не удалось записать звук с микрофона.');
        return;
      }
      if (input) input.placeholder = 'Распознаю речь…';
      button?.classList.add('busy');
      const result = await cat.audio.transcribe({
        source: 'mic',
        wav: arrayBufferToBase64(recording.wav),
      });
      if (result.text) {
        input.value = input.value ? `${input.value} ${result.text}` : result.text;
        input.focus();
      } else {
        dictationError('Диктовка: речь не распознана — попробуйте говорить ближе к микрофону.');
      }
    } catch (error) {
      const text = friendlyError(error);
      // The endpoint has no recognition: remember it until the settings change,
      // so the next click explains at once instead of recording in vain.
      const missing = /Распознавание речи недоступно|Расшифровка речи недоступна/.test(text);
      if (missing) state.asrMissing = true;
      dictationError(`Диктовка: ${text}`, missing
        ? { short: 'Нет распознавания речи у провайдера — нужен «Адрес распознавания» в настройках API.', action: 'settings' }
        : { short: `Диктовка: ${text}` });
    } finally {
      if (input) input.placeholder = placeholder;
      button?.classList.remove('recording', 'busy');
      button?.setAttribute('aria-pressed', 'false');
      updateAudioUi();
    }
  }

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------

  function openApiModal() {
    $('api-modal').hidden = false;
    void loadSettings();
  }

  function wire() {
    $('apibutton').addEventListener('click', openApiModal);
    $('api-close').addEventListener('click', () => { $('api-modal').hidden = true; });
    $('api-save').addEventListener('click', () => void saveSettings());
    $('api-test').addEventListener('click', () => void testConnection());
    // Switching the preset fills the form with its defaults; «Сохранить» applies them.
    state.ui.provider?.select?.addEventListener('change', onProviderChange);
    $('api-asr-base')?.addEventListener('input', () => applyProviderUi(currentPreset()));
    cat.window.onOpenSection?.((section) => {
      if (section === 'api' && !document.body.classList.contains('compact')) openApiModal();
    });
    $('api-root-pick').addEventListener('click', async () => {
      const folder = await cat.settings.pickFolder();
      if (folder) {
        $('api-root').value = folder;
        await saveSettings();
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !$('api-modal').hidden) $('api-modal').hidden = true;
    });

    // The composer lives in the mascot's bottom bar; the console only shows
    // the dialog and the list of the saved ones.
    $('newchat').addEventListener('click', () => void newSession());
    $('agent-new').addEventListener('click', () => void newSession());
    $('agent-clear').addEventListener('click', async () => {
      if (state.sessionId) await cat.agent.reset(state.sessionId);
      await newSession();
    });

    $('record-toggle').addEventListener('click', () => void toggleRecording());
    $('mic-toggle').addEventListener('click', () => toggleSource('mic'));
    $('system-toggle').addEventListener('click', () => toggleSource('system'));

    // The microphone in the composer is for dictation only: the text lands in
    // the field, it is not sent on its own.
    for (const [buttonId, inputId] of [['mic', 'cmd'], ['mic-pet', 'cmd-pet']]) {
      const button = $(buttonId);
      if (!button) continue;
      button.addEventListener('click', () => {
        if (audio.dictating) {
          audio.stopDictating();
          return;
        }
        void dictateInto(inputId, button);
      });
    }

    // The composer by the cat — the same chat, but from the mascot window.
    const petInput = $('cmd-pet');
    const petSend = $('send-pet');
    if (petInput && petSend) {
      petSend.addEventListener('click', () => {
        if (state.running) {
          void stopAgent();
          return;
        }
        const value = petInput.value;
        petInput.value = '';
        void sendToAgent(window.catFiles?.attachTo(value) ?? value);
      });
      petInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          petSend.click();
        }
      });
      $('newchat-pet').addEventListener('click', () => void newSession());
    }

    // The mascot asks for a fresh dialog through the host shim.
    window.addEventListener('cat:open-session', (event) => {
      const sessionId = event.detail?.sessionId;
      if (sessionId) {
        state.sessionId = sessionId;
        pushMessage('error', `Открыт диалог ${String(sessionId).slice(0, 8)}`);
      }
    });

    cat.settings.onChange(onSettingsChanged);

    // The stream of the answer comes through this channel: the reply to the
    // run can overtake the last chunks, and the tail must not get lost.
    cat.agent.onEvent(handleAgentEvent);

    // Conversations started from the mascot window arrive here too.
    cat.chat.onMessage((message) => {
      if (!message?.text) return;
      // Our own answer is already on screen — do not repeat it.
      if (message.origin && ownRequests.has(message.origin)) return;
      pushMessage(message.role === 'assistant' ? 'assistant' : 'user', message.text);
    });
  }

  async function boot() {
    buildUi();
    wire();
    // The presets must be in the select before the settings fill the form.
    await loadProviderPresets();
    await loadSettings();
    renderMessages();
    renderTranscripts();
    updateAudioUi();
    updateSendButton();
    await renderSessions();
    // The feed follows the answer until the user scrolls up on his own.
    state.ui.messages?.box?.addEventListener('scroll', updateNewButton);
    if (new URLSearchParams(location.search).get('open') === 'api') openApiModal();

    // `--smoke=текст`: one full turn through the real UI, logged for the terminal.
    // Several questions can be passed separated by `||` — they go in one session.
    // audio/panel/record are service modes, not questions (see below).
    const smoke = new URLSearchParams(location.search).get('smoke');
    if (smoke && smoke !== 'audio' && smoke !== 'panel' && smoke !== 'record') {
      for (const question of smoke.split('||').map((part) => part.trim()).filter(Boolean)) {
        await sendToAgent(question);
      }
      const last = state.messages[state.messages.length - 1];
      console.error(`[smoke] ${last?.role ?? 'none'}: ${last?.text ?? '(пусто)'}`);
    }
    if (smoke === 'panel') {
      // Checks the handle in the corner: it has to bring the panel back.
      const handle = document.getElementById('handle');
      handle.click();
      console.error(`[smoke-panel] handle нажат, виден=${Boolean(handle.offsetParent)}`);
    }
    if (smoke === 'record') {
      // Checks that one recording session writes one mixed file.
      const started = await audio.startRecording(['mic', 'system']);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      // Switching a source off in the middle must not split the file.
      audio.setSourceEnabled('system', false);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const finished = await audio.stopRecording();
      const seconds = finished ? (Math.round(finished.durationMs / 100) / 10).toFixed(1) : '0';
      console.error(`[smoke-record] старт=${started} файлов=${finished ? 1 : 0} ${seconds}с`);
    }
    if (smoke === 'audio') {
      // Checks that both sources really produce PCM: permission, stream,
      // AudioContext, AudioWorklet and the level meter. Each source is
      // measured in its own session: startRecording([source]) opens exactly
      // one stream, and the meter of that session reports its levels.
      const levels = [];
      const originalOnLevel = audio.options.onLevel;
      audio.options.onLevel = (source, level) => {
        levels.push({ source, level });
        originalOnLevel(source, level);
      };
      // The smoke probes the meter, not a real recording: the mixed WAV of
      // the probe is not saved and not sent to the agent.
      const originalOnSession = audio.options.onSession;
      audio.options.onSession = () => {};
      try {
        for (const source of ['mic', 'system']) {
          const before = levels.length;
          await audio.startRecording([source]);
          const started = audio.isSourceEnabled(source);
          await new Promise((resolve) => setTimeout(resolve, 2500));
          const own = levels.slice(before).filter((entry) => entry.source === source);
          const peak = own.reduce((max, entry) => (entry.level > max ? entry.level : max), 0);
          console.error(`[smoke-audio] ${source}=${started} chunks=${own.length} peak=${peak.toFixed(5)}`);
          await audio.stopRecording();
        }
      } finally {
        audio.options.onLevel = originalOnLevel;
        audio.options.onSession = originalOnSession;
      }
    }
  }

  window.catUi = {
    sendToAgent,
    newSession,
    loadSession,
    renderSessions,
    toggleMic: () => toggleRecording(),
    toggleRecording,
    toggleSource: (source) => toggleSource(source),
    loadSettings,
    isRunning: () => state.running,
    stop: () => stopAgent(),
    state,
  };

  void boot();
})();
