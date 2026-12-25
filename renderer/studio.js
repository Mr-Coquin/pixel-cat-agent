'use strict';

/**
 * Студия кота: настройки анимаций и костюмов.
 *
 * Здесь три вещи:
 *
 *   1. Индекс ассетов. Рендерер не умеет читать диск, поэтому список кадров и
 *      манифест приходят из главного процесса (`cat.assets.list()`).
 *
 *   2. Регистрация поз. Код знает про 16 базовых анимаций, а на диске могут
 *      лежать новые: группы кадров вида `yarn_0..3` и описание в
 *      `assets/manifest.json`. Оба источника сливаются сюда.
 *
 *   3. Сам экран студии: карточки с живыми превью (кот в превью реально
 *      проигрывает кадры), переключатели анимаций и выбор костюма.
 *
 * Превью крутит один общий тикер на все карточки. Он останавливается, когда
 * превью уехало за экран (IntersectionObserver) или вкладка скрыта
 * (`document.hidden`), а кадры костюмов грузятся по мере проигрывания, по
 * очереди, а не все сразу.
 */
(function () {
  const assets = {
    files: new Set(),
    manifest: null,
    costumes: new Map(),
    loaded: false,
  };

  /** Понятные названия для поз, которых нет в коде. */
  const LABEL_BY_PREFIX = {
    yarn: 'Играет с клубком',
    coffee: 'Пьёт кофе',
    ramen: 'Ест рамен',
    chips: 'Ест чипсы',
    sleep: 'Спит',
    window: 'Открывает окно',
    stretch: 'Потягивается',
    yawn: 'Зевает',
  };

  /** Проблема: кадры взгляда (look_*) — это не анимация кота, а микровыражения. */
  const IGNORED_PREFIXES = new Set(['look']);

  /**
   * Кадры-переходы (lie-down, wake, brake) — служебные: ими кот садится,
   * просыпается и тормозит. Отдельной анимации в них нет, поэтому карточек
   * в студии у них не будет, но через spriteUrl они остаются доступны.
   */
  let transitionFrames = new Set();

  /** Что делает каждая из новых поз — текст в карточке настроек. */
  const TEXT_BY_PREFIX = {
    yarn: 'Кот гоняет клубок и подбрасывает его.',
    coffee: 'Кот поднимает кружку, над ней идёт пар.',
    ramen: 'Кот ест рамен палочками, от бульона идёт пар.',
    chips: 'Кот достаёт чипсу из пачки и роняет крошки.',
    sleep: 'Кот дремлет, вверх уходят z-z-z.',
    window: 'Кот поднимается и открывает окно.',
    stretch: 'Кот потягивается, вытягивает передние лапы.',
    yawn: 'Кот широко зевает, потом облизывается.',
    celebrate: 'Кот радуется: задача выполнена.',
    run_right: 'Кот бежит вправо.',
    run_left: 'Кот бежит влево.',
  };

  let ctx = null;
  /** Карточки собраны? Пока студия закрыта, пересборка откладывается. */
  let built = false;

  const studioElement = document.getElementById('studio');
  const animCards = document.getElementById('anim-cards');
  const costumeCards = document.getElementById('costume-cards');
  const costumeNote = document.getElementById('costume-note');
  const activityGrid = document.getElementById('activity-grid');

  // --- Индекс ассетов -------------------------------------------------------

  const loadAssets = async () => {
    const list = await window.cat?.assets?.list?.().catch(() => null);
    if (!list) return;
    assets.files = new Set(list.files ?? []);
    assets.manifest = list.manifest ?? null;
    assets.costumes = new Map();
    for (const file of assets.files) {
      const match = /^costumes\/([^/]+)\/(.+)\.png$/.exec(file);
      if (!match) continue;
      const [, id, frame] = match;
      if (!assets.costumes.has(id)) assets.costumes.set(id, new Set());
      assets.costumes.get(id).add(frame);
    }
    assets.loaded = true;
    transitionFrames = readTransitionFrames();
    mergePoses();
    registerCostumeAnimations();
    if (ctx) {
      // Новые позы и костюмы появились: карточки надо пересобрать.
      built = false;
      if (studioIsOpen()) buildCards(true);
      // The costume may have been picked before the inventory arrived.
      ctx.repaint?.();
    }
  };

  const costumeHas = (id, frame) => Boolean(assets.costumes.get(id)?.has(frame));

  /** Путь к кадру: костюм, если в нём есть этот кадр, иначе базовый спрайт. */
  const spriteUrl = (frame) => {
    const costume = ctx?.settings?.costume;
    if (costume && costume !== 'base' && costumeHas(costume, frame)) {
      return `assets/costumes/${costume}/${frame}.png`;
    }
    return `assets/${frame}.png`;
  };

  // --- Позы ------------------------------------------------------------------

  /** Группы кадров на диске: `yarn_0.png`, `yarn_1.png` → префикс `yarn`. */
  const frameGroups = () => {
    const groups = new Map();
    for (const file of assets.files) {
      const match = /^([a-z][a-z0-9]*)[_-](\d+)\.png$/.exec(file);
      if (!match) continue;
      const [, prefix, index] = match;
      if (IGNORED_PREFIXES.has(prefix)) continue;
      if (!groups.has(prefix)) groups.set(prefix, []);
      groups.get(prefix).push({ name: `${prefix}_${index}`, index: Number(index) });
    }
    return groups;
  };

  /** Кадры поз-переходов: их помечает манифест полем role. */
  const readTransitionFrames = () => {
    const frames = new Set();
    const manifest = assets.manifest;
    if (!manifest || typeof manifest !== 'object') return frames;
    const source = manifest.poses ?? manifest.animations ?? manifest;
    const entries = Array.isArray(source)
      ? source.map((item) => [item?.key ?? item?.name ?? item?.id, item])
      : Object.entries(source);
    for (const [, value] of entries) {
      if (!value || value.role !== 'transition') continue;
      for (const frame of value.frames ?? []) frames.add(frame);
      for (const frame of value.intro ?? []) frames.add(frame);
      for (const frame of value.outro ?? []) frames.add(frame);
    }
    return frames;
  };

  /** Поза целиком состоит из кадров-переходов — карточка ей не нужна. */
  const isTransitionPose = (poseKey) => {
    const frames = ctx?.poses?.[poseKey]?.frames ?? [];
    return frames.length > 0 && frames.every((frame) => transitionFrames.has(frame));
  };

  const usedFrames = () => {
    const used = new Set();
    for (const spec of Object.values(ctx.poses)) {
      for (const frame of spec.frames ?? []) used.add(frame);
    }
    return used;
  };

  const humanize = (key) => {
    const text = String(key ?? '').replace(/[-_]+/g, ' ').trim();
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Поза';
  };

  /** Позы из манифеста — формат терпимый: объект, массив или список кадров. */
  const readManifestPoses = () => {
    const manifest = assets.manifest;
    if (!manifest || typeof manifest !== 'object') return {};
    const source = manifest.poses ?? manifest.animations ?? manifest;
    const out = {};
    const add = (key, value) => {
      if (!key) return;
      const frames = Array.isArray(value) ? value : Array.isArray(value?.frames) ? value.frames : null;
      if (!frames?.length) return;
      out[key] = {
        frames: frames.filter((frame) => assets.files.has(`${frame}.png`)),
        durations: Array.isArray(value?.durations) ? value.durations : null,
        label: value?.label ?? null,
      };
    };
    if (Array.isArray(source)) {
      for (const item of source) add(item?.key ?? item?.name ?? item?.id, item);
      return out;
    }
    if (source && typeof source === 'object') {
      for (const [key, value] of Object.entries(source)) {
        if (key === 'version' || key === 'generatedAt' || key === 'notes') continue;
        add(key, value);
      }
    }
    return out;
  };

  /**
   * Сливает новые позы в набор из кода: сначала группы кадров с диска, потом
   * манифест (он точнее: там лежат названия и длительности кадров).
   */
  const mergePoses = () => {
    if (!ctx) return;
    const used = usedFrames();
    for (const [prefix, entries] of frameGroups()) {
      const frames = entries
        .sort((a, b) => a.index - b.index)
        .map((entry) => entry.name);
      if (!frames.length) continue;
      // Уже есть поза из этих кадров — ничего не меняем.
      if (frames.every((frame) => used.has(frame))) continue;
      const existing = ctx.poses[prefix];
      const existingFrames = (existing?.frames ?? []).filter((frame) => frame.startsWith(`${prefix}_`));
      if (existingFrames.length && existingFrames.length >= frames.length) continue;
      ctx.poses[prefix] = {
        label: existing?.label ?? LABEL_BY_PREFIX[prefix] ?? humanize(prefix),
        tone: existing?.tone ?? 'accent',
        frames,
        durations: frames.map((_, index) => (index === frames.length - 1 ? 320 : 190)),
      };
      registerAnimation(prefix);
    }

    for (const [key, entry] of Object.entries(readManifestPoses())) {
      if (!entry.frames.length) continue;
      const existing = ctx.poses[key];
      ctx.poses[key] = {
        label: entry.label ?? existing?.label ?? LABEL_BY_PREFIX[key] ?? humanize(key),
        tone: existing?.tone ?? 'accent',
        frames: entry.frames,
        durations: entry.durations?.length
          ? entry.durations
          : entry.frames.map((_, index) => (index === entry.frames.length - 1 ? 320 : 190)),
      };
      registerAnimation(key);
    }
  };

  /** У каждой новой позы появляется переключатель в настройках. */
  const registerAnimation = (poseKey) => {
    if (!ctx) return;
    if (ctx.animations.some((entry) => entry.pose === poseKey)) return;
    // Переходы остаются в наборе поз (кот ими пользуется), но карточки у них нет.
    if (isTransitionPose(poseKey)) return;
    const key = poseKey;
    ctx.animations.push({
      key,
      label: ctx.poses[poseKey]?.label ?? humanize(poseKey),
      pose: poseKey,
      text: TEXT_BY_PREFIX[poseKey] ?? `Кот выполняет позу «${ctx.poses[poseKey]?.label ?? humanize(poseKey)}».`,
    });
    if (ctx.settings.animations[key] === undefined) ctx.settings.animations[key] = true;
    // Save: new switches get the "off" class and the choice is remembered.
    ctx.saveSettings?.();
  };

  /** Костюм меняет картинку, но не набор поз — проверяем, что кадры на месте. */
  const registerCostumeAnimations = () => {
    if (!ctx) return;
    for (const costume of ctx.costumes) {
      if (costume.id === 'base') continue;
      const frames = assets.costumes.get(costume.id) ?? new Set();
      if (!frames.size) continue;
      costume.ready = true;
    }
  };

  // --- Подписи ---------------------------------------------------------------

  /** Русские окончания: 1 кадр, 2 кадра, 5 кадров. */
  const plural = (count, one, few, many) => {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 === 1 && mod100 !== 11) return `${count} ${one}`;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} ${few}`;
    return `${count} ${many}`;
  };

  /** Длительность позы: «1,2 с». */
  const formatSeconds = (durations) => {
    const total = (durations ?? []).reduce((sum, value) => sum + (Number(value) || 0), 0);
    if (!total) return '0 с';
    return `${(total / 1000).toFixed(1).replace('.', ',')} с`;
  };

  // --- Живые превью ----------------------------------------------------------

  /**
   * Кадры грузятся через очередь: за раз не больше MAX_INFLIGHT файлов, кэш
   * ограничен. Так студия не вытягивает все кадры костюмов разом — подгружает
   * их по мере проигрывания.
   */
  const MAX_INFLIGHT = 8;
  const FRAME_CACHE_LIMIT = 96;

  const frameCache = new Map();
  const loadQueue = [];
  let inflight = 0;

  const pumpQueue = () => {
    while (inflight < MAX_INFLIGHT && loadQueue.length) {
      const url = loadQueue.shift();
      const entry = frameCache.get(url);
      if (!entry || entry.ready) continue;
      inflight += 1;
      const done = () => {
        entry.ready = true;
        inflight = Math.max(0, inflight - 1);
        pumpQueue();
      };
      entry.image.addEventListener('load', done, { once: true });
      entry.image.addEventListener('error', done, { once: true });
      entry.image.src = url;
    }
  };

  /** Запись кадра; если её нет — встаёт в очередь на загрузку. */
  const ensureFrame = (url) => {
    const cached = frameCache.get(url);
    if (cached) {
      // Кадр снова в работе: переносим его в конец кэша.
      frameCache.delete(url);
      frameCache.set(url, cached);
      return cached;
    }
    const entry = { image: new Image(), ready: false };
    entry.image.decoding = 'async';
    frameCache.set(url, entry);
    if (frameCache.size > FRAME_CACHE_LIMIT) {
      frameCache.delete(frameCache.keys().next().value);
    }
    loadQueue.push(url);
    pumpQueue();
    return entry;
  };

  const previews = new Map();
  let rafId = null;
  let observer = null;
  let watchdogId = null;
  let lastTickAt = 0;

  /** Как часто сторож проверяет, что кадры вообще рисуются. */
  const WATCHDOG_MS = 250;

  const studioIsOpen = () => Boolean(studioElement) && !studioElement.hidden;

  /**
   * Видно ли превью. IntersectionObserver — основной источник, но когда окно
   * перекрывают, кадры не рисуются и уведомления не приходят: тогда смотрим на
   * положение карточки сами.
   */
  const previewOnScreen = (state) => {
    if (state.visible !== null) return state.visible;
    const rect = state.element.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    return rect.bottom > 0
      && rect.right > 0
      && rect.top < window.innerHeight
      && rect.left < window.innerWidth;
  };

  /** Один проход по всем превью: считаем время и меняем кадр. */
  const advancePreviews = (now) => {
    const speed = Math.max(50, Number(ctx?.settings?.speed ?? 100)) / 100;
    let active = 0;
    for (const state of previews.values()) {
      if (!state.element.isConnected) continue;
      if (!previewOnScreen(state)) continue;
      active += 1;
      const delta = now - state.last;
      state.last = now;
      // После паузы догонять нельзя: начинаем отсчёт заново.
      if (delta > 0 && delta < 400) state.elapsed += delta * speed;
      else state.elapsed = 0;
      let guard = 0;
      while (guard < 120) {
        const duration = state.durations[state.index % state.durations.length];
        if (state.elapsed < duration) break;
        state.elapsed -= duration;
        state.index = (state.index + 1) % state.frames.length;
        guard += 1;
      }
      if (state.index !== state.shown) {
        const url = state.resolve(state.frames[state.index]);
        const entry = ensureFrame(url);
        if (entry.ready) {
          state.shown = state.index;
          const image = state.element.querySelector('img');
          if (image) image.src = url;
        }
      }
      // Следующий кадр берём заранее: к моменту показа он уже готов.
      ensureFrame(state.resolve(state.frames[(state.index + 1) % state.frames.length]));
    }
    return active;
  };

  /**
   * Единственный тикер студии: считает кадры сразу для всех видимых превью.
   * Превью вне экрана и в скрытой вкладке не считаются вовсе, поэтому в простое
   * рендерер не крутит rAF.
   */
  const previewTick = (now) => {
    rafId = null;
    lastTickAt = now;
    if (!studioIsOpen() || document.hidden) return;
    const active = advancePreviews(now);
    if (active > 0) rafId = requestAnimationFrame(previewTick);
  };

  /**
   * Сторож: окно могут перекрыть, и тогда Chromium перестаёт рисовать кадры —
   * rAF молчит. Превью в карточке всё равно должно жить, поэтому в такие
   * паузы двигаем кадры по часам.
   */
  const watchdogTick = () => {
    if (!studioIsOpen() || document.hidden) return;
    const now = performance.now();
    if (now - lastTickAt < WATCHDOG_MS) return;
    lastTickAt = now;
    advancePreviews(now);
  };

  const startTicker = () => {
    if (!studioIsOpen() || document.hidden) return;
    if (watchdogId === null) {
      watchdogId = setInterval(watchdogTick, WATCHDOG_MS);
      lastTickAt = performance.now();
    }
    if (rafId === null) rafId = requestAnimationFrame(previewTick);
  };

  const stopTicker = () => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
    if (watchdogId !== null) clearInterval(watchdogId);
    watchdogId = null;
  };

  /**
   * После смены вкладки наблюдатель ещё не успел ответить, что новые карточки
   * видны: сбрасываем его ответ, чтобы видимость посчитали заново.
   */
  const resetVisibility = () => {
    for (const state of previews.values()) state.visible = null;
  };

  /** Превью вне экрана не считаются: их кадры не нужны, пока их не видно. */
  const observePreview = (element) => {
    if (!observer) {
      if (typeof IntersectionObserver !== 'function') return;
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const state = previews.get(entry.target);
          if (!state) continue;
          state.visible = entry.isIntersecting;
          if (state.visible) {
            state.last = performance.now();
            state.elapsed = 0;
          }
        }
        startTicker();
      }, { threshold: 0 });
    }
    observer.observe(element);
  };

  /** Убирает превью ушедшей карточки из тикера и из наблюдателя. */
  const resetPreviews = (container) => {
    if (!container) return;
    for (const [element, state] of [...previews]) {
      if (!container.contains(element)) continue;
      observer?.unobserve(element);
      previews.delete(element);
    }
  };

  /**
   * Делает превью живым: кадры проигрываются в цикле, кадр за кадром.
   * `resolve` отдаёт адрес картинки — для костюма это другой файл.
   */
  const attachPreview = (element, frames, durations, resolve) => {
    if (!frames?.length) return;
    const list = Array.from(frames);
    previews.set(element, {
      element,
      frames: list,
      durations: durations?.length ? Array.from(durations) : list.map(() => 200),
      // Стартуем не с первого кадра: так превью выглядят по-разному и не
      // показывают всем карточкам один и тот же момент.
      index: Math.floor(Math.random() * list.length),
      shown: -1,
      elapsed: 0,
      last: performance.now(),
      visible: null,
      resolve,
    });
    observePreview(element);
  };

  // --- Карточки --------------------------------------------------------------

  const buildAnimationCards = () => {
    if (!animCards || !ctx) return;
    resetPreviews(animCards);
    animCards.textContent = '';
    for (const animation of ctx.animations) {
      const spec = ctx.poses[animation.pose];
      if (!spec) continue;
      const card = document.createElement('article');
      card.className = 'studio-card';
      card.dataset.anim = animation.key;
      card.title = animation.text;

      const preview = document.createElement('button');
      preview.type = 'button';
      preview.className = 'studio-preview studio-preview-button';
      preview.title = 'Показать на коте';
      preview.setAttribute('aria-label', `Показать на коте: ${animation.label}`);
      const image = document.createElement('img');
      image.className = 'sprite studio-sprite';
      image.alt = '';
      image.width = 160;
      image.height = 160;
      preview.appendChild(image);

      const body = document.createElement('div');
      body.className = 'studio-card-body';

      const title = document.createElement('h3');
      title.className = 'studio-card-title';
      title.textContent = animation.label;

      const foot = document.createElement('div');
      foot.className = 'studio-card-foot';

      const meta = document.createElement('span');
      meta.className = 'studio-meta';
      meta.textContent = `${plural(spec.frames.length, 'кадр', 'кадра', 'кадров')} · ${formatSeconds(spec.durations)}`;

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'studio-btn';
      toggle.dataset.variant = 'switch';
      const syncToggle = () => {
        const on = Boolean(ctx.settings.animations[animation.key]);
        toggle.dataset.on = String(on);
        toggle.textContent = on ? 'Вкл' : 'Выкл';
      };
      toggle.addEventListener('click', () => {
        ctx.settings.animations[animation.key] = !ctx.settings.animations[animation.key];
        ctx.saveSettings();
        syncToggle();
      });
      syncToggle();

      foot.append(meta, toggle);
      body.append(title, foot);
      card.append(preview, body);
      animCards.appendChild(card);

      preview.addEventListener('click', () => ctx.applyPose(animation.pose));
      attachPreview(preview, spec.frames, spec.durations, spriteUrl);
    }
  };

  /** Кнопки «Надеть» — их состояние меняется без пересборки карточек. */
  const wearButtons = new Map();

  const syncCostumeState = () => {
    for (const [id, button] of wearButtons) {
      const on = ctx.settings.costume === id;
      button.dataset.on = String(on);
      button.textContent = on ? 'Надето' : 'Надеть';
    }
    for (const card of costumeCards.querySelectorAll('.studio-card')) {
      card.classList.toggle('is-active', card.dataset.costume === ctx.settings.costume);
    }
  };

  const buildCostumeCards = () => {
    if (!costumeCards || !ctx) return;
    resetPreviews(costumeCards);
    costumeCards.textContent = '';
    wearButtons.clear();
    const available = ctx.costumes.filter((costume) => costume.id === 'base' || costume.ready);
    for (const costume of available) {
      const card = document.createElement('article');
      card.className = 'studio-card';
      card.dataset.costume = costume.id;
      card.title = costume.text;

      const preview = document.createElement('div');
      preview.className = 'studio-preview';
      const image = document.createElement('img');
      image.className = 'sprite studio-sprite';
      image.alt = '';
      image.width = 160;
      image.height = 160;
      preview.appendChild(image);

      const body = document.createElement('div');
      body.className = 'studio-card-body';

      const title = document.createElement('h3');
      title.className = 'studio-card-title';
      title.textContent = costume.label;

      const foot = document.createElement('div');
      foot.className = 'studio-card-foot';

      const meta = document.createElement('span');
      meta.className = 'studio-meta';
      const frames = costume.id === 'base' ? 0 : (assets.costumes.get(costume.id)?.size ?? 0);
      meta.textContent = costume.id === 'base'
        ? 'базовый вид'
        : plural(frames, 'кадр', 'кадра', 'кадров');

      const wear = document.createElement('button');
      wear.type = 'button';
      wear.className = 'studio-btn';
      wear.dataset.variant = 'apply';
      wearButtons.set(costume.id, wear);
      wear.addEventListener('click', () => {
        // Костюм пишется только здесь и только через wearCostume: батч
        // saveSettings больше не тратит costume, и окно со старой копией
        // настроек не может откатить выбор другого окна.
        ctx.wearCostume(costume.id);
        ctx.repaint();
        syncCostumeState();
      });

      foot.append(meta, wear);
      body.append(title, foot);
      card.append(preview, body);
      costumeCards.appendChild(card);

      // Превью костюма идёт по кадрам той же позы, что и базовый кот: кадры
      // подгружаются по одному, по мере проигрывания.
      const idleFrames = ctx.poses.idle?.frames ?? ['idle_0'];
      const idleDurations = ctx.poses.idle?.durations ?? null;
      const costumeFrames = costume.id === 'base'
        ? idleFrames
        : idleFrames.filter((frame) => costumeHas(costume.id, frame));
      const ordered = costumeFrames.length
        ? costumeFrames
        : [...(assets.costumes.get(costume.id) ?? [])].sort().slice(0, 6);
      attachPreview(preview, ordered.length ? ordered : ['idle_0'], idleDurations, (frame) => (
        costume.id !== 'base' && costumeHas(costume.id, frame)
          ? `assets/costumes/${costume.id}/${frame}.png`
          : `assets/${frame}.png`
      ));
    }
    syncCostumeState();
    if (costumeNote) {
      const missing = ctx.costumes.filter((costume) => costume.id !== 'base' && !costume.ready);
      costumeNote.textContent = missing.length
        ? `Ещё не готовы: ${missing.map((costume) => costume.label).join(', ')}.`
        : '';
    }
  };

  const buildActivityGrid = () => {
    if (!activityGrid || !ctx) return;
    activityGrid.textContent = '';
    for (const group of ctx.activities ?? []) {
      const block = document.createElement('section');
      block.className = 'studio-activity-group';

      const head = document.createElement('div');
      head.className = 'studio-activity-head';
      const title = document.createElement('h4');
      title.className = 'studio-activity-title';
      title.textContent = group.label;
      head.appendChild(title);
      if (group.hint) {
        const hint = document.createElement('p');
        hint.className = 'studio-activity-hint';
        hint.textContent = group.hint;
        head.appendChild(hint);
      }

      const list = document.createElement('div');
      list.className = 'studio-activity-list';
      for (const activity of group.items) {
        const row = document.createElement('div');
        row.className = 'studio-activity-item';
        const name = document.createElement('span');
        name.className = 'studio-activity-name';
        name.textContent = activity.label;
        row.appendChild(name);
        if (!group.locked) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'studio-btn studio-btn-sm';
          button.dataset.variant = 'switch';
          const sync = () => {
            const on = ctx.settings.activities.includes(activity.key);
            button.dataset.on = String(on);
            button.textContent = on ? 'Вкл' : 'Выкл';
          };
          button.addEventListener('click', () => {
            const list2 = ctx.settings.activities;
            ctx.settings.activities = list2.includes(activity.key)
              ? list2.filter((item) => item !== activity.key)
              : [...list2, activity.key];
            ctx.saveSettings();
            sync();
          });
          sync();
          row.appendChild(button);
        } else {
          const tag = document.createElement('span');
          tag.className = 'studio-activity-state';
          tag.textContent = 'ставит агент';
          row.appendChild(tag);
        }
        list.appendChild(row);
      }
      block.append(head, list);
      activityGrid.appendChild(block);
    }
  };

  const buildCards = (force = false) => {
    if (!ctx) return;
    if (built && !force) return;
    buildAnimationCards();
    buildCostumeCards();
    buildActivityGrid();
    built = true;
  };

  // --- Экран -----------------------------------------------------------------

  /** Полоса под активной вкладкой едет по transform, без пересборки вкладок. */
  const moveIndicator = (tab, instant = false) => {
    const nav = document.getElementById('studio-tabs');
    const indicator = nav?.querySelector('.studio-tab-indicator');
    if (!nav || !indicator || !tab) return;
    if (instant) indicator.style.transition = 'none';
    indicator.style.width = `${tab.offsetWidth}px`;
    indicator.style.transform = `translateX(${tab.offsetLeft}px)`;
    if (instant) {
      requestAnimationFrame(() => { indicator.style.transition = ''; });
    }
  };

  const setTab = (name) => {
    let active = null;
    for (const tab of document.querySelectorAll('[data-studio-tab]')) {
      const selected = tab.dataset.studioTab === name;
      tab.setAttribute('aria-selected', String(selected));
      if (selected) active = tab;
    }
    for (const panel of document.querySelectorAll('[data-studio-panel]')) {
      panel.hidden = panel.dataset.studioPanel !== name;
    }
    resetVisibility();
    moveIndicator(active);
    startTicker();
  };

  const open = (tab = 'anim') => {
    if (!studioElement) return;
    studioElement.hidden = false;
    document.body.classList.add('studio-open');
    buildCards();
    resetVisibility();
    setTab(tab);
    startTicker();
  };

  const close = () => {
    if (!studioElement) return;
    studioElement.hidden = true;
    document.body.classList.remove('studio-open');
    stopTicker();
  };

  const refresh = () => {
    built = false;
    if (studioIsOpen()) buildCards();
  };

  const bind = () => {
    if (!studioElement) return;
    const nav = document.getElementById('studio-tabs');
    if (nav && !nav.querySelector('.studio-tab-indicator')) {
      const indicator = document.createElement('span');
      indicator.className = 'studio-tab-indicator';
      indicator.setAttribute('aria-hidden', 'true');
      nav.appendChild(indicator);
    }
    for (const tab of document.querySelectorAll('[data-studio-tab]')) {
      tab.addEventListener('click', () => setTab(tab.dataset.studioTab));
    }
    document.getElementById('studio-close')?.addEventListener('click', close);
    document.getElementById('studio-more')?.addEventListener('click', () => {
      close();
      ctx?.openModal?.();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !studioElement.hidden) {
        event.stopPropagation();
        close();
      }
    });
    // Скрытая вкладка: превью стоят, тикер не крутится.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopTicker();
      else startTicker();
    });
  };

  window.catStudio = {
    init(options) {
      ctx = options;
      bind();
      // Карточки собираются при открытии студии, а не при старте каждого окна.
      void loadAssets();
    },
    open,
    close,
    refresh,
    spriteUrl,
    isOpen: () => Boolean(studioElement && !studioElement.hidden),
  };
})();
