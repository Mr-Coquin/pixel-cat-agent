const seq = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}_${i}`);
  const even = (count, last) => Array.from({ length: count }, (_, i) => (i === count - 1 ? last : 120));

  // Frame timings follow the Codex v2 animation rows.
  // Здесь только подписи и тон: кадры и длительности берутся из
  // renderer/assets/manifest.json, который грузится при старте (см. loadManifest).
  // Таблица ниже — запасной вариант на случай, пока манифест не пришёл.
  const POSES = {
    idle: { label: 'Отдыхает', tone: 'accent', frames: seq('idle', 6), durations: [280, 110, 110, 140, 140, 320] },
    work: { label: 'Работает', tone: 'accent', frames: seq('running', 6), durations: [120, 120, 120, 120, 120, 220] },
    waiting: { label: 'Ждёт ответа', tone: 'warning', frames: seq('waiting', 6), durations: [150, 150, 150, 150, 150, 260] },
    review: { label: 'Проверяет', tone: 'accent', frames: seq('review', 6), durations: [150, 150, 150, 150, 150, 280] },
    failed: { label: 'Ошибка', tone: 'danger', frames: seq('failed', 8), durations: [140, 140, 140, 140, 140, 140, 140, 240] },
    wave: { label: 'Машет', tone: 'success', frames: seq('waving', 4), durations: [140, 140, 140, 280] },
    jump: { label: 'Прыгает', tone: 'success', frames: seq('jumping', 5), durations: [140, 140, 140, 140, 280] },
    celebrate: { label: 'Празднует', tone: 'success', frames: seq('celebrate', 5), durations: [180, 180, 200, 180, 320] },
    run_right: { label: 'Бежит вправо', tone: 'accent', frames: seq('running-right', 8), durations: even(8, 220) },
    run_left: { label: 'Бежит влево', tone: 'accent', frames: seq('running-left', 8), durations: even(8, 220) },
    coffee: { label: 'Пьёт кофе', tone: 'accent', frames: seq('coffee', 7), durations: [320, 300, 300, 300, 520, 300, 420] },
    phone: { label: 'Листает телефон', tone: 'accent', frames: seq('phone', 4), durations: [340, 320, 360, 460], hold: { 0: 160, 3: 40 } },
    chips: { label: 'Ест чипсы', tone: 'success', frames: seq('chips', 7), durations: [300, 240, 240, 240, 240, 300, 460] },
    ramen: { label: 'Ест рамен', tone: 'success', frames: seq('ramen', 4), durations: [320, 280, 300, 420] },
    sleep: { label: 'Спит', tone: 'accent', frames: seq('sleep', 3), durations: [900, 1100, 900] },
    window: { label: 'Открывает окно', tone: 'accent', frames: seq('window', 4), durations: [340, 320, 340, 560], hold: { 0: 160 } },
    yarn: { label: 'Играет с клубком', tone: 'success', frames: seq('yarn', 4), durations: [260, 220, 260, 340], hold: { 0: 240, 3: 160 } },
    stretch: { label: 'Потягивается', tone: 'accent', frames: seq('stretch', 3), durations: [420, 700, 460] },
    yawn: { label: 'Зевает', tone: 'accent', frames: seq('yawn', 3), durations: [420, 320, 420], hold: { 1: 380 } },
    // Переходные позы: к ним приходят кадры lie-down, wake и brake.
    'lie-down': { label: 'Ложится', tone: 'accent', frames: seq('lie-down', 2), durations: [180, 240] },
    wake: { label: 'Просыпается', tone: 'accent', frames: seq('wake', 3), durations: [220, 260, 340] },
    brake: { label: 'Тормозит', tone: 'accent', frames: seq('brake', 1), durations: [220] },
  };

  // Паузы на ключевых кадрах живут отдельно от поз: студия пересобирает
  // таблицу поз по манифесту и не сохраняет лишние поля.
  const POSE_HOLDS = Object.fromEntries(
    Object.entries(POSES).map(([key, spec]) => [key, spec.hold ?? {}]),
  );

  // Метаданные поз: стойка, точки прерывания, режим цикла, вес и кулдаун.
  //
  // Список кадров и длительности сверяются с манифестом скриптом
  // assets:check, поэтому новые поля лежат отдельной таблицей и не трогают
  // сами позы. Манифест приносит свои значения (stance, interruptAt, loop,
  // weight, cooldown, intro, outro) — они перекрывают эти.
  const POSE_META = {
    idle:      { stance: 'sit',   interruptAt: [0, 5], loop: 'forward',  weight: 1,   cooldown: 20000 },
    work:      { stance: 'sit',   interruptAt: [0, 5], loop: 'forward',  weight: 1,   cooldown: 8000 },
    waiting:   { stance: 'stand', interruptAt: [0, 5], loop: 'forward',  weight: 1,   cooldown: 8000 },
    review:    { stance: 'sit',   interruptAt: [0, 5], loop: 'forward',  weight: 1,   cooldown: 15000 },
    failed:    { stance: 'sit',   interruptAt: [0, 7], loop: 'forward',  weight: 1,   cooldown: 20000 },
    wave:      { stance: 'sit',   interruptAt: [0, 3], loop: 'forward',  weight: 1,   cooldown: 30000 },
    jump:      { stance: 'stand', interruptAt: [0, 4], loop: 'forward',  weight: 1,   cooldown: 30000 },
    celebrate: { stance: 'sit',   interruptAt: [0, 4], loop: 'forward',  weight: 2,   cooldown: 60000 },
    run_right: { stance: 'run',   interruptAt: [0, 7], loop: 'forward',  weight: 1,   cooldown: 0 },
    run_left:  { stance: 'run',   interruptAt: [0, 7], loop: 'forward',  weight: 1,   cooldown: 0 },
    coffee:    { stance: 'sit',   interruptAt: [0, 6], loop: 'forward',  weight: 2,   cooldown: 30000 },
    phone:     { stance: 'sit',   interruptAt: [0, 3], loop: 'forward',  weight: 1,   cooldown: 30000 },
    chips:     { stance: 'sit',   interruptAt: [0, 6], loop: 'forward',  weight: 0.5, cooldown: 45000 },
    ramen:     { stance: 'sit',   interruptAt: [0, 3], loop: 'forward',  weight: 1,   cooldown: 45000 },
    yarn:      { stance: 'sit',   interruptAt: [0, 3], loop: 'forward',  weight: 1,   cooldown: 30000 },
    window:    { stance: 'sit',   interruptAt: [0, 3], loop: 'forward',  weight: 1,   cooldown: 30000 },
    sleep:     { stance: 'lie',   interruptAt: [0, 2], loop: 'pingpong', weight: 1,   cooldown: 120000 },
    stretch:   { stance: 'sit',   interruptAt: [0, 2], loop: 'pingpong', weight: 1,   cooldown: 30000 },
    yawn:      { stance: 'sit',   interruptAt: [0, 2], loop: 'pingpong', weight: 1,   cooldown: 30000 },
    'lie-down': { stance: 'lie',  interruptAt: [0],    loop: 'forward',  weight: 0,   cooldown: 0 },
    wake:      { stance: 'sit',   interruptAt: [0],    loop: 'forward',  weight: 0,   cooldown: 0 },
    brake:     { stance: 'run',   interruptAt: [0],    loop: 'forward',  weight: 0,   cooldown: 0 },
  };

  // Якоря глаз — контракт взгляда (бриф, R6): у позы с открытыми глазами
  // манифест приносит eye {x1,y1,x2,y2,r} — центры обоих глаз в координатах
  // холста 320×320 и радиус зоны глаза. Зрачки рисует рендер поверх спрайта;
  // для поз с подвижной головой дизайнеры добавляют покадровую карту
  // eyeFrames. Таблица живёт отдельно от POSES: студия пересобирает позы по
  // манифесту и теряет лишние поля (как POSE_HOLDS).
  const POSE_EYES = {};
  const GAZE_COLORS = { pupil: '#161b26', highlight: '#f4f6fb' };

  /**
   * Манифест — источник правды по кадрам.
   *
   * Позы берутся из renderer/assets/manifest.json: там лежат и номера кадров,
   * и длительности, и поведение позы (стойка, точки прерывания, режим цикла,
   * вес, кулдаун, переходные кадры). Без этого приложение показывало бы старые
   * кадры, пока манифест не доехал, и студия с котом показывали бы разное
   * число кадров.
   */
  const applyManifest = (manifest) => {
    const entries = manifest?.poses ?? {};
    for (const [key, entry] of Object.entries(entries)) {
      const frames = Array.isArray(entry?.frames) ? entry.frames : [];
      if (!frames.length) continue;
      const existing = POSES[key];
      // Пауза на ключевом кадре: hold[i] добавляется к длительности кадра.
      const hold = {};
      for (const item of Array.isArray(entry.hold) ? entry.hold : []) {
        const index = Number(item?.frame);
        if (Number.isInteger(index)) hold[index] = Number(item?.ms) || 0;
      }
      POSES[key] = {
        label: existing?.label ?? entry.label ?? key,
        tone: existing?.tone ?? 'accent',
        frames,
        durations: Array.isArray(entry?.durations) && entry.durations.length
          ? entry.durations
          : (existing?.durations ?? frames.map(() => 160)),
      };
      if (Object.keys(hold).length) POSE_HOLDS[key] = hold;
      // Манифест приносит и поведение позы: стойку, точки прерывания,
      // режим цикла, вес, кулдаун и переходные кадры.
      const meta = POSE_META[key] ?? (POSE_META[key] = {});
      if (entry.stance) meta.stance = entry.stance;
      if (Array.isArray(entry.interruptAt) && entry.interruptAt.length) meta.interruptAt = entry.interruptAt;
      if (entry.loop?.mode) meta.loop = entry.loop.mode;
      if (Number.isFinite(entry.weight)) meta.weight = entry.weight;
      if (Number.isFinite(entry.cooldown)) meta.cooldown = entry.cooldown;
      if (Array.isArray(entry.intro) && entry.intro.length) meta.intro = entry.intro;
      if (Array.isArray(entry.outro) && entry.outro.length) meta.outro = entry.outro;
      // Якорь глаз: без него зрачки не рисуются. Комплект Claude Design несёт
      // не только базовые якоря кадров, но и отдельные карты для каждого
      // костюма: шляпы и повязка пирата сдвигают/закрывают один из глаз.
      const eye = isValidEyeAnchor(entry.eye)
        ? entry.eye
        : Object.values(entry.eyeFrames ?? {}).find((value) => isValidEyeAnchor(value));
      if (eye) {
        POSE_EYES[key] = {
          eye,
          eyeFrames: entry.eyeFrames ?? null,
          costumeEyes: entry.costumeEyes ?? null,
        };
      } else {
        delete POSE_EYES[key];
      }
    }
  };

  const loadManifest = async () => {
    try {
      const list = await window.cat?.assets?.list?.();
      if (list?.manifest) {
        applyManifest(list.manifest);
        // Цвета зрачка и блика — из палитры модели; в коде только запасные.
        const gaze = list.manifest.gaze;
        if (typeof gaze?.pupil === 'string') GAZE_COLORS.pupil = gaze.pupil;
        if (typeof gaze?.highlight === 'string') GAZE_COLORS.highlight = gaze.highlight;
      }
    } catch {
      // Манифест не пришёл — работаем на запасной таблице.
    }
  };

  const GAZE_DEADZONE = 38;

  // Быстрые кнопки под котом: поза и реплика к ней.
  const QUICK_SAY = {
    coffee: 'Держи кофе',
    chips: 'Чипсы с рыбным вкусом',
    ramen: 'Рамен палочками — вкусно',
    phone: 'Листаю ленту',
    wave: 'Привет!',
  };

  // --- Sound ---------------------------------------------------------------
  let audioCtx = null;
  let masterGain = null;
  let audioReady = false;
  let muted = localStorage.getItem('pet-muted') === '1';

  const markAudioReady = () => {
    audioReady = true;
    // Unlock the audio context: browsers keep it suspended until a gesture, and a
    // silent buffer is the cheapest way to make it start playing.
    const ctx = audio();
    if (!ctx) return;
    try {
      const buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
    } catch {
      // audio is a bonus, never a blocker
    }
  };
  window.addEventListener('pointerdown', markAudioReady, { once: true });
  window.addEventListener('keydown', markAudioReady, { once: true });

  const audio = () => {
    if (!audioCtx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return null;
      audioCtx = new Ctor();
    }
    if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => {});
    if (!masterGain) {
      masterGain = audioCtx.createGain();
      masterGain.connect(audioCtx.destination);
    }
    masterGain.gain.value = Math.max(0, Math.min(1, (Number(localStorage.getItem('pet-volume') ?? 100)) / 100));
    return audioCtx;
  };

  const tone = (ctx, { type = 'sine', from, to, duration, gain = 0.12, delay = 0 }) => {
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    const t0 = ctx.currentTime + delay;
    osc.type = type;
    osc.frequency.setValueAtTime(from, t0);
    if (to && to !== from) osc.frequency.exponentialRampToValueAtTime(to, t0 + duration);
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.exponentialRampToValueAtTime(gain, t0 + 0.02);
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(amp).connect(masterGain ?? ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.05);
  };

  const noise = (ctx, { duration, gain = 0.08, freq = 1200, q = 1, delay = 0, type = 'bandpass' }) => {
    const frames = Math.max(1, Math.floor(ctx.sampleRate * duration));
    const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < frames; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / frames);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = freq;
    filter.Q.value = q;
    const amp = ctx.createGain();
    amp.gain.value = gain;
    src.connect(filter).connect(amp).connect(masterGain ?? ctx.destination);
    src.start(ctx.currentTime + delay);
  };

  const SOUNDS = {
    idle: (ctx) => {
      // Purr: low amplitude-modulated noise.
      const duration = 1.4;
      const frames = Math.floor(ctx.sampleRate * duration);
      const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < frames; i += 1) {
        const t = i / ctx.sampleRate;
        const lfo = 0.5 + 0.5 * Math.sin(2 * Math.PI * 24 * t);
        data[i] = (Math.random() * 2 - 1) * lfo;
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 480;
      const amp = ctx.createGain();
      amp.gain.value = 0.5;
      source.connect(filter).connect(amp).connect(masterGain ?? ctx.destination);
      source.start();
    },
    meow: (ctx) => {
      tone(ctx, { type: 'sawtooth', from: 480, to: 900, duration: 0.26, gain: 0.15 });
      tone(ctx, { type: 'sine', from: 760, to: 520, duration: 0.42, gain: 0.12, delay: 0.22 });
    },
    wave: (ctx) => {
      tone(ctx, { type: 'sawtooth', from: 500, to: 880, duration: 0.2, gain: 0.13 });
      tone(ctx, { from: 640, to: 700, duration: 0.34, gain: 0.1, delay: 0.18 });
    },
    jump: (ctx) => tone(ctx, { type: 'triangle', from: 420, to: 980, duration: 0.22, gain: 0.1 }),
    celebrate: (ctx) => [660, 880, 1180].forEach((f, i) =>
      tone(ctx, { type: 'triangle', from: f, to: f, duration: 0.16, gain: 0.1, delay: i * 0.11 })),
    coffee: (ctx) => [0, 0.16, 0.32].forEach((d) =>
      noise(ctx, { duration: 0.09, freq: 900, q: 3, gain: 0.07, delay: d })),
    chips: (ctx) => [0, 0.1, 0.19, 0.3].forEach((d) =>
      noise(ctx, { duration: 0.05, freq: 2600, q: 1.2, gain: 0.07, delay: d, type: 'highpass' })),
    ramen: (ctx) => {
      noise(ctx, { duration: 0.42, freq: 700, q: 2, gain: 0.07 });
      tone(ctx, { from: 300, to: 520, duration: 0.42, gain: 0.05 });
    },
    phone: (ctx) => {
      noise(ctx, { duration: 0.06, freq: 3200, gain: 0.04, type: 'highpass' });
      noise(ctx, { duration: 0.06, freq: 3200, gain: 0.04, type: 'highpass', delay: 0.15 });
    },
    work: (ctx) => tone(ctx, { type: 'square', from: 900, to: 900, duration: 0.03, gain: 0.03 }),
    waiting: (ctx) => {
      tone(ctx, { from: 880, to: 880, duration: 0.12, gain: 0.06 });
      tone(ctx, { from: 1320, to: 1320, duration: 0.14, gain: 0.05, delay: 0.12 });
    },
    failed: (ctx) => tone(ctx, { from: 420, to: 240, duration: 0.42, gain: 0.09 }),
    review: (ctx) => tone(ctx, { from: 700, to: 700, duration: 0.08, gain: 0.05 }),
  };

  const playSound = (pose) => {
    if (muted || !audioReady) return;
    const ctx = audio();
    if (!ctx) return;
    const fn = SOUNDS[pose];
    if (!fn) return;
    try {
      fn(ctx);
    } catch {
      // audio is a bonus, never a blocker
    }
  };

  const stage = document.getElementById('stage');
  const track = document.getElementById('track');
  const sprite = document.getElementById('sprite');
  const bubble = document.getElementById('bubble');
  const badge = document.getElementById('badge');
  const badgeText = document.getElementById('badge-text');
  const status = document.getElementById('status');
  const cmdInput = document.getElementById('cmd');
  const micButton = document.getElementById('mic');
  let poseButtons = [...document.querySelectorAll('[data-pose]')];

  let current = 'idle';        // состояние, которое прислал агент или пользователь
  let agentBusy = false;       // агент отвечает в любом из окон
  let playing = 'idle';        // поза, которую видно на экране прямо сейчас
  let frameIndex = 0;
  let frameDirection = 1;
  let frameElapsed = 0;
  let lastTick = 0;
  let rafId = null;
  let currentFrames = POSES.idle.frames;
  let currentDurations = POSES.idle.durations;
  let transitionQueue = [];
  let poseQueue = [];
  let queueWaitStarted = 0;
  let bubbleLockUntil = 0;
  let statusLockUntil = 0;

  // Local messages (diagnostics, voice errors, help hints) must survive the next
  // server state frame, so they hold a short lock.
  const setBubble = (text, ms = 12000) => {
    bubbleLockUntil = Date.now() + ms;
    bubble.textContent = text;
    bubble.hidden = false;
  };
  const setStatus = (text, ms = 6000) => {
    statusLockUntil = Date.now() + ms;
    status.textContent = text;
  };

  // --- Проигрывание поз ------------------------------------------------------
  // Один тайкер на весь рендерер: requestAnimationFrame с аккумулятором
  // времени. Пропущенные кадры не догоняются рывком, на скрытой вкладке
  // воспроизведение стоит.
  const FADE_MS = 100;          // кроссфейд между позами разной стойки
  const MAX_SWITCH_WAIT = 900;  // сколько ждём ближайшую точку прерывания
  const URGENT_POSES = new Set(['failed']);

  // P0-5. Пиксель-арт без мыла.
  //
  // Спрайты рисует браузер, и за image-rendering отвечает CSS. Всё, что
  // рисует код, обязано работать без сглаживания, а кадр 320x320 должен
  // попадать на экран целым числом пикселей — иначе картинку пересэмплируют.
  const ART_SIZE = 320;
  const pixelContext = (ctx) => {
    if (!ctx) return ctx;
    ctx.imageSmoothingEnabled = false;
    ctx.imageSmoothingQuality = 'low';
    return ctx;
  };
  // Целочисленный масштаб: 0.5, 1, 1.5... Никаких дробных пикселей.
  const integerScale = (box, natural = ART_SIZE) => {
    const raw = box / natural;
    if (!Number.isFinite(raw) || raw <= 0) return 1;
    return Math.max(0.5, Math.floor(raw * 2) / 2);
  };

  // Стек спрайта: <img> с кадром + canvas-оверлей зрачков. Оба слоя лежат в
  // одной коробке, поэтому анимация позы двигает их синхронно и зрачки не
  // «плавают» относительно глаз.
  const spriteStack = document.getElementById('sprite-stack');

  // Второй слой для кроссфейда: старый кадр ложится поверх нового и гаснет.
  // Это canvas, а не <img>: кадр копируется в него один в один, поэтому
  // картинка не мылится.
  const ghost = document.createElement('canvas');
  ghost.className = 'sprite-ghost';
  ghost.setAttribute('aria-hidden', 'true');
  spriteStack.appendChild(ghost);
  let fadeTimer = null;

  // --- Зрачки поверх спрайта (R6) ---------------------------------------
  // Якоря приходят из манифеста в координатах холста 320×320, поэтому backing
  // store оверлея всегда 320×320, а CSS растягивает его до размеров стека:
  // зрачок смещается целыми пикселями холста и не мылится ни на одном
  // целочисленном масштабе.
  const eyesCanvas = document.createElement('canvas');
  eyesCanvas.className = 'sprite-eyes';
  eyesCanvas.setAttribute('aria-hidden', 'true');
  eyesCanvas.width = ART_SIZE;
  eyesCanvas.height = ART_SIZE;
  spriteStack.insertBefore(eyesCanvas, ghost);

  const GAZE_RAMP_PX = 140;  // на каком расстоянии зрачок отклоняется полностью
  let gazePointer = null;   // последний курсор; null — смотреть в центр
  let eyesRafId = null;

  // Радиус зрачка от радиуса зоны глаза.
  const pupilRadiusOf = (eyeR) => Math.max(1, Math.round(eyeR * 0.4));

  // Зрачок — «пиксельный» диск: круг собирается из целых пикселей холста,
  // иначе arc рисует сглаженные края и на пиксель-арте это видно.
  const drawPupil = (ctx, x, y, eyeR) => {
    const r = pupilRadiusOf(eyeR);
    const cx = Math.round(x);
    const cy = Math.round(y);
    ctx.fillStyle = GAZE_COLORS.pupil;
    for (let dy = -r; dy <= r; dy += 1) {
      const half = Math.round(Math.sqrt(Math.max(0, r * r - dy * dy)));
      ctx.fillRect(cx - half, cy + dy, half * 2 + 1, 1);
    }
    // блик — светлый квадрат в верхнем левом углу зрачка
    const spark = Math.max(1, Math.round(r / 2));
    ctx.fillStyle = GAZE_COLORS.highlight;
    ctx.fillRect(cx - r, cy - r, spark, spark);
  };

  // Якорь глаза валиден, если все координаты числа и радиус положительный.
  const isValidEyeAnchor = (value) => Boolean(value)
    && [value.x1, value.y1, value.x2, value.y2, value.r].every((n) => Number.isFinite(n))
    && value.r >= 1;

  // Якорь текущего кадра: покадровая карта важнее общей для позы. Явный null
  // в карте значит «в этом кадре глаза закрыты» — зрачков не рисуем;
  // отсутствующий ключ — якорь позы по умолчанию.
  const eyeAnchorsForFrame = () => {
    const pose = POSE_EYES[playing];
    if (!pose) return null;
    // Переходные кадры принадлежат другой стойке — зрачки не рисуем.
    if (transitionQueue.length) return null;
    const frame = currentFrames[frameIndex % currentFrames.length];
    if (!frame) return null;
    const pickFrame = (map) => {
      if (!map) return undefined;
      if (Object.prototype.hasOwnProperty.call(map, frame)) return map[frame];
      if (Object.prototype.hasOwnProperty.call(map, String(frameIndex))) return map[String(frameIndex)];
      return undefined;
    };
    // Костюмные якоря важнее базовых: у пирата один глаз под повязкой, у
    // зимней шапки/колпака волшебника рамка глаз смещена вместе с убором.
    let anchor;
    const costume = settings.costume;
    if (costume && costume !== 'base') {
      const fromCostume = pickFrame(pose.costumeEyes?.[costume]);
      if (fromCostume !== undefined) anchor = fromCostume;
    }
    if (anchor === undefined) {
      const fromBase = pickFrame(pose.eyeFrames);
      if (fromBase !== undefined) anchor = fromBase;
    }
    if (anchor === undefined) anchor = pose.eye;
    if (anchor === null) return null;        // кадр с закрытыми глазами
    return isValidEyeAnchor(anchor) ? anchor : pose.eye;
  };

  const drawEyes = () => {
    const ctx = eyesCanvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, ART_SIZE, ART_SIZE);
    const anchors = eyeAnchorsForFrame();
    // Взгляд выключен или якоря нет — оверлей пуст, спрайт как есть.
    if (!anchors || !settings.gaze) return;
    // На прищуренных кадрах веко уже нарисовано поверх радужки: оверлей
    // круглого зрачка перекрыл бы веко, поэтому такие кадры не трогаем.
    if (anchors.lid === 'half' || anchors.lid === 'closed') return;
    const rect = eyesCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const eyePairs = [
      [anchors.x1, anchors.y1, 'x1'],
      [anchors.x2, anchors.y2, 'x2'],
    ];
    const pupilRadius = pupilRadiusOf(anchors.r);
    const maxShift = Math.max(0, anchors.r - pupilRadius);
    for (const [eyeX, eyeY, eyeKey] of eyePairs) {
      if (anchors.patch === eyeKey) continue; // второй глаз под повязкой пирата
      let dx = 0;
      let dy = 0;
      if (gazePointer) {
        const vx = gazePointer.x - (rect.left + (eyeX / ART_SIZE) * rect.width);
        const vy = gazePointer.y - (rect.top + (eyeY / ART_SIZE) * rect.height);
        const len = Math.hypot(vx, vy);
        if (len > GAZE_DEADZONE / 2) {
          // Отклонение растёт с расстоянием до курсора и упирается в зону глаза.
          const shift = Math.min(1, (len - GAZE_DEADZONE / 2) / GAZE_RAMP_PX) * maxShift;
          dx = (vx / len) * shift;
          dy = (vy / len) * shift;
        }
      }
      drawPupil(ctx, eyeX + dx, eyeY + dy, anchors.r);
    }
  };

  // Перерисовка зрачков — не чаще кадра: pointermove сыпет событиями.
  const scheduleEyeRedraw = () => {
    if (eyesRafId !== null) return;
    eyesRafId = requestAnimationFrame(() => {
      eyesRafId = null;
      // Скрытая вкладка: тикер стоит, зрачки перерисуются при возврате.
      if (document.hidden) return;
      drawEyes();
    });
  };

  // Размер кота в отдельном окне (R9): спрайт масштабируется целым шагом
  // integerScale от свободного места в окне — и при выборе размера в
  // настройках, и при ручном растягивании рамки. В панели размер задаёт CSS.
  const applyPetScale = () => {
    if (!document.body.classList.contains('compact')) {
      spriteStack.style.width = '';
      spriteStack.style.height = '';
      return;
    }
    const box = Math.min(stage.clientWidth, stage.clientHeight);
    if (!box) return;
    const size = Math.round(ART_SIZE * integerScale(box));
    spriteStack.style.width = `${size}px`;
    spriteStack.style.height = `${size}px`;
    scheduleEyeRedraw();
  };
  window.addEventListener('resize', applyPetScale);

  // Поведение позы: стойка, точки прерывания, режим цикла.
  const stanceOf = (pose) => POSE_META[pose]?.stance ?? 'stand';
  const loopModeOf = (pose) => POSE_META[pose]?.loop ?? 'forward';
  const interruptAtOf = (pose) => {
    const frames = POSES[pose]?.frames ?? [];
    const list = (POSE_META[pose]?.interruptAt ?? [0])
      .filter((index) => Number.isInteger(index) && index >= 0 && index < frames.length);
    return list.length ? list : [0];
  };
  // Длительность кадра: база из манифеста плюс пауза hold[i] на ключевом кадре.
  const effectiveDurations = (pose) => {
    const durations = POSES[pose]?.durations ?? [];
    const holds = POSE_HOLDS[pose] ?? {};
    return durations.map((value, index) => (value || 160) + (holds[index] || 0));
  };

  const speedFactor = () => Math.max(0.1, (Number(settings.speed) || 100) / 100);

  function paintSprite() {
    if (!currentFrames.length) {
      scheduleEyeRedraw();
      return;
    }
    const frame = transitionQueue.length
      ? transitionQueue[0].frame
      : currentFrames[frameIndex % currentFrames.length];
    sprite.src = window.catStudio?.spriteUrl?.(frame) ?? `assets/${frame}.png`;
    scheduleEyeRedraw();
  }

  function currentFrameDuration() {
    if (transitionQueue.length) return transitionQueue[0].ms;
    if (!currentDurations.length) return 160;
    return currentDurations[frameIndex % currentDurations.length] || 160;
  }

  function advanceFrame() {
    // Переходные кадры из манифеста проигрываются один раз и уходят.
    if (transitionQueue.length) {
      transitionQueue.shift();
      // Переходные кадры стоят на месте: показываем их без покачивания.
      if (!transitionQueue.length) sprite.style.animation = '';
      paintSprite();
      return;
    }
    const count = currentFrames.length;
    if (count <= 1) return;
    if (loopModeOf(playing) === 'pingpong' && count > 2) {
      // Короткие позы играются туда-обратно: 0-1-2-1, без прыжка 2->0.
      let next = frameIndex + frameDirection;
      if (next >= count) {
        next = count - 2;
        frameDirection = -1;
      } else if (next < 0) {
        next = 1;
        frameDirection = 1;
      }
      frameIndex = next;
    } else {
      frameIndex = (frameIndex + 1) % count;
    }
    paintSprite();
  }

  // Кроссфейд: текущий кадр копируется в canvas и гаснет за FADE_MS.
  function crossfade() {
    const ctx = ghost.getContext('2d');
    if (!ctx) return;
    pixelContext(ctx);
    ghost.width = ART_SIZE;
    ghost.height = ART_SIZE;
    try {
      ctx.clearRect(0, 0, ghost.width, ghost.height);
      ctx.drawImage(sprite, 0, 0, ghost.width, ghost.height);
    } catch {
      // кадр еще не готов — переход выйдет резким, но без поломки
    }
    ghost.style.transition = 'none';
    ghost.style.opacity = '1';
    void ghost.offsetWidth;               // reflow: иначе переход не стартует
    ghost.style.transition = `opacity ${FADE_MS}ms linear`;
    ghost.style.opacity = '0';
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      ghost.style.transition = 'none';
      ghost.style.opacity = '0';
    }, FADE_MS + 80);
  }

  // Переходные кадры из манифеста: у каждого своя длительность.
  const transitionTimeline = (frames) => frames.map((frame) => {
    for (const [pose, spec] of Object.entries(POSES)) {
      const index = (spec.frames ?? []).indexOf(frame);
      if (index >= 0) {
        const holds = POSE_HOLDS[pose] ?? {};
        return { frame, ms: (spec.durations?.[index] || 140) + (holds[index] || 0) };
      }
    }
    return { frame, ms: 140 };
  });

  // Поставить позу: переходные кадры из манифеста, иначе кроссфейд между
  // позами, иначе обычная подмена кадра.
  function startPose(pose, { fade = false } = {}) {
    const spec = POSES[pose] ?? POSES.idle;
    const previous = playing;
    const stanceChanged = stanceOf(previous) !== stanceOf(pose);
    const transition = [
      ...(stanceChanged ? (POSE_META[previous]?.outro ?? []) : []),
      ...(POSE_META[pose]?.intro ?? []),
    ];
    playing = pose;
    currentFrames = spec.frames;
    currentDurations = effectiveDurations(pose);
    frameIndex = 0;
    frameDirection = 1;
    frameElapsed = 0;
    // Сдвиг головы остаётся от прошлой позы, а взгляд уже не работает —
    // кот «косит» в сторону. Возвращаем трек на место.
    track.style.transform = 'translate(0, 0)';
    transitionQueue = transitionTimeline(transition);
    // Переход рисуем без покачивания: это кадры перехода, а не поза.
    sprite.style.animation = transitionQueue.length ? 'none' : '';
    stage.className = `stage pose-${pose}`;
    // Кроссфейд снимает старый кадр до подмены картинки: между двумя
    // позами силуэт не меняется мгновенно.
    if (!transitionQueue.length && fade && previous !== pose) crossfade();
    paintSprite();
    syncPoseUi(pose);
  }

  // Новая поза не включается сразу: она встаёт в очередь и ждёт ближайшей
  // точки прерывания текущей. Срочные события прерывают позу сразу.
  function requestPose(pose, { urgent = false } = {}) {
    const target = POSES[pose] ? pose : 'idle';
    if (target === playing && !poseQueue.length) return;
    const last = poseQueue[poseQueue.length - 1];
    if (last && last.pose === target) {
      last.urgent = last.urgent || urgent;
      return;
    }
    poseQueue.push({ pose: target, urgent });
    if (poseQueue.length === 1) queueWaitStarted = performance.now();
    ensureTicker();
  }

  function serviceQueue() {
    if (!poseQueue.length) return;
    const next = poseQueue[0];
    const waited = performance.now() - queueWaitStarted;
    const canSwitch = next.urgent
      || waited >= MAX_SWITCH_WAIT
      || interruptAtOf(playing).includes(frameIndex);
    if (!canSwitch) return;
    poseQueue.shift();
    queueWaitStarted = poseQueue.length ? performance.now() : 0;
    startPose(next.pose, { fade: true });
  }

  // Перерисовать текущий кадр (например, после смены костюма).
  function renderFrame(pose) {
    const target = POSES[pose] ? pose : playing;
    if (target !== playing) {
      requestPose(target);
      return;
    }
    paintSprite();
    ensureTicker();
  }

  function tick(now) {
    rafId = requestAnimationFrame(tick);
    if (document.hidden) {
      lastTick = now;
      return;
    }
    const delta = Math.min(Math.max(now - lastTick, 0), 100);
    lastTick = now;
    frameElapsed += delta * speedFactor();
    if (frameElapsed >= currentFrameDuration()) {
      frameElapsed = 0;                  // пропущенные кадры не догоняем рывком
      advanceFrame();
    }
    serviceQueue();
  }

  function ensureTicker() {
    if (rafId !== null) return;
    lastTick = performance.now();
    rafId = requestAnimationFrame(tick);
  }

  const syncPoseUi = (pose) => {
    const spec = POSES[pose] ?? POSES.idle;
    badgeText.textContent = spec.label;
    badge.dataset.tone = spec.tone;
    for (const button of poseButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.pose === pose));
    }
    if (Date.now() > statusLockUntil) {
      status.textContent = `Состояние: ${spec.label.toLowerCase()}`;
    }
  };

  function apply(state) {
    const pose = POSES[state.pose] ? state.pose : 'idle';
    agentBusy = Boolean(state.busy);
    const changed = pose !== current;
    current = pose;
    if (changed) {
      playSound(pose);
      // Позу, которую кот уже показывает, не перезапускаем заново.
      if (playing !== pose) requestPose(pose, { urgent: URGENT_POSES.has(pose) });
    }
    syncPoseUi(playing);
    if (Date.now() > bubbleLockUntil) {
      if (state.message && settings.bubble) {
        bubble.textContent = state.message;
        bubble.hidden = false;
      } else {
        bubble.textContent = '';
        bubble.hidden = true;
      }
    }
    // Списки приходят только тогда, когда они изменились.
    if (state.history) renderLog(state.history);
    if (state.chats) renderChats(state.chats);
  }

  const logElement = document.getElementById('log');
  const logToggle = document.getElementById('logtoggle');
  const renderLog = (history) => {
    if (!history.length) {
      logElement.innerHTML = '<div class="row-item"><span class="who">пока пусто</span><span class="user">Напиши коту задачу — здесь появится диалог.</span></div>';
      return;
    }
    logElement.innerHTML = history
      .map((entry) => {
        const who = entry.role === 'pet' ? 'кот' : entry.role === 'system' ? 'система' : 'ты';
        const cls = entry.role === 'pet' ? 'pet' : entry.role === 'system' ? 'system' : 'user';
        return `<div class="row-item"><span class="who">${who}:</span><span class="txt ${cls}"></span></div>`;
      })
      .join('');
    const nodes = logElement.querySelectorAll('.row-item .txt');
    history.forEach((entry, index) => {
      if (nodes[index]) nodes[index].textContent = entry.text;
    });
    logElement.scrollTop = logElement.scrollHeight;
  };
  logToggle.addEventListener('click', () => {
    const open = logToggle.getAttribute('aria-pressed') !== 'true';
    logToggle.setAttribute('aria-pressed', String(open));
    logElement.hidden = !open;
    if (open) {
      chatsToggle.setAttribute('aria-pressed', 'false');
      chatsElement.hidden = true;
    }
  });

  // --- Files ----------------------------------------------------------------
  const attachments = [];
  const filesElement = document.getElementById('files');
  const fileInput = document.getElementById('fileinput');
  const MAX_FILE_BYTES = 10 * 1024 * 1024;

  const renderFiles = () => {
    filesElement.innerHTML = '';
    filesElement.hidden = attachments.length === 0;
    attachments.forEach((item, index) => {
      const chip = document.createElement('span');
      chip.className = 'chip';
      const label = document.createElement('span');
      label.textContent = item.name;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Убрать ${item.name}`);
      remove.addEventListener('click', () => {
        attachments.splice(index, 1);
        renderFiles();
      });
      chip.append(label, remove);
      filesElement.appendChild(chip);
    });
  };

  // Файлы уже лежат в рабочей папке — агенту нужны их имена. Список уходит
  // вместе с вопросом один раз, дальше чипы не нужны.
  window.catFiles = {
    attachTo: (text) => {
      if (!attachments.length) return text;
      const list = attachments.map((item) => `- ${item.path}`).join('\n');
      attachments.length = 0;
      renderFiles();
      return `${String(text ?? '').trim()}\n\nФайлы к задаче — прочитай их по путям:\n${list}`.trim();
    },
  };

  const toBase64 = async (file) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(binary);
  };

  const uploadFiles = async (fileList) => {
    for (const file of fileList) {
      if (file.size > MAX_FILE_BYTES) {
        setBubble(`${file.name} — больше 10 МБ, кот не возьмёт`, 6000);
        continue;
      }
      try {
        setStatus(`Загружаю ${file.name}…`);
        const data = await toBase64(file);
        const response = await fetch('api/upload', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: file.name, data }),
        });
        if (!response.ok) throw new Error(`http ${response.status}`);
        const result = await response.json();
        attachments.push({ name: result.name, path: result.path, size: result.size });
        renderFiles();
        setBubble(`Файл принят: ${result.name}`, 8000);
      } catch (error) {
        setBubble(`Не удалось загрузить ${file.name}: ${error?.message ?? 'ошибка'}`, 8000);
      }
    }
    setStatus('Файлы на месте');
  };

  document.getElementById('attach').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const list = [...(fileInput.files ?? [])];
    fileInput.value = '';
    if (list.length) void uploadFiles(list);
  });
  window.addEventListener('dragover', (event) => {
    event.preventDefault();
    document.body.classList.add('dropping');
  });
  window.addEventListener('dragleave', (event) => {
    if (event.relatedTarget) return;
    document.body.classList.remove('dropping');
  });
  window.addEventListener('drop', (event) => {
    event.preventDefault();
    document.body.classList.remove('dropping');
    const list = [...(event.dataTransfer?.files ?? [])];
    if (list.length) void uploadFiles(list);
  });

  // --- Chats created by the pet ---------------------------------------------
  const chatsElement = document.getElementById('chats');
  const chatsToggle = document.getElementById('chatstoggle');
  const renderChats = (chats) => {
    if (!chats.length) {
      chatsElement.innerHTML = '<div class="item"><span class="txt">Чатов пока нет — напиши коту задачу.</span></div>';
      return;
    }
    chatsElement.innerHTML = '';
    for (const chat of chats) {
      const item = document.createElement('div');
      item.className = 'item';
      const text = document.createElement('span');
      text.className = 'txt';
      text.textContent = chat.task || chat.id;
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = 'Открыть';
      open.addEventListener('click', () => {
        const agent = window.mcode?.miniapp?.agent;
        if (!agent?.open) {
          setBubble('Хост не умеет открывать чаты');
          return;
        }
        agent.open(chat.id).catch(() => setBubble('Не удалось открыть чат'));
      });
      item.append(text, open);
      chatsElement.appendChild(item);
    }
  };
  chatsToggle.addEventListener('click', () => {
    const open = chatsToggle.getAttribute('aria-pressed') !== 'true';
    chatsToggle.setAttribute('aria-pressed', String(open));
    chatsElement.hidden = !open;
    if (open) {
      logToggle.setAttribute('aria-pressed', 'false');
      logElement.hidden = true;
    }
  });

  async function send(patch) {
    try {
      const response = await fetch('api/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...patch, source: 'user' }),
      });
      if (response.ok) apply(await response.json());
    } catch {
      status.textContent = 'Состояние недоступно';
    }
  }

  for (const button of poseButtons) {
    button.addEventListener('click', () => {
      holdBackground();
      send({ pose: button.dataset.pose, message: '' });
    });
  }

  // The composer talks to the agent, the way the host chat does.
  // While the agent works the same button stops it.
  document.getElementById('send').addEventListener('click', () => {
    if (window.catUi?.isRunning?.()) {
      void window.catUi.stop();
      return;
    }
    const value = cmdInput.value;
    cmdInput.value = '';
    void window.catUi?.sendToAgent?.(window.catFiles.attachTo(value));
  });
  cmdInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      document.getElementById('send').click();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      modal.hidden = true;
      return;
    }
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    if (event.key === 'l' || event.key === 'L' || event.key === 'д' || event.key === 'Д') {
      event.preventDefault();
      logToggle.click();
      return;
    }
    // Arrow keys move the popped-out window, even when dragging does not work.
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      if (!win?.update) return;
      event.preventDefault();
      const step = event.shiftKey ? 80 : 24;
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      // В панели у окна кота нет известной позиции — двигать нечего: без этой
      // проверки стрелки швыряли окно кота в угол экрана из панели.
      refreshWindowState().then(() => {
        const base = windowPos;
        if (!base) return;
        const x = Math.round(base.x + dx);
        const y = Math.round(base.y + dy);
        windowPos = { x, y };
        win.update({ x, y }).catch(() => {});
      });
      return;
    }
    const keys = ['idle', 'work', 'waiting', 'review', 'failed', 'wave', 'jump', 'coffee', 'phone'];
    if (event.code === 'Space') {
      event.preventDefault();
      holdBackground();
      send({ pose: 'wave', message: '' });
      return;
    }
    if (event.key === '0') {
      holdBackground();
      send({ pose: 'celebrate', message: '' });
      return;
    }
    const index = Number(event.key) - 1;
    if (Number.isInteger(index) && index >= 0 && index < keys.length) {
      holdBackground();
      send({ pose: keys[index], message: '' });
    }
  });

  // Взгляд рисует оверлей зрачков по якорям из манифеста (см. drawEyes): для
  // позы без якоря (закрытые глаза, прищур) кадр остаётся как нарисован.
  //
  // Курсор слушает всё окно, а не только сцену: зрачки работают и над
  // композером, и над облачком. Зрачки идут за курсором без анимации — это
  // прямая реакция на ввод, а не самостоятельное движение, поэтому
  // prefers-reduced-motion их не выключает (кот и так живёт в обход reduced
  // motion, см. styles.css). На скрытой вкладке событий нет — перерисовки
  // не происходят.
  window.addEventListener('pointermove', (event) => {
    gazePointer = { x: event.clientX, y: event.clientY };
    scheduleEyeRedraw();
  }, { passive: true });
  document.addEventListener('pointerleave', () => {
    gazePointer = null;
    scheduleEyeRedraw();
  });

  // --- Settings + modal ------------------------------------------------------
  // Every animation can be switched off on its own, and the cat's free-time
  // activities are listed separately: he only does what is enabled here.
  const ANIMATIONS = [
    { key: 'bob', label: 'Покачивание', pose: 'idle', text: 'Спокойное покачивание на месте.' },
    { key: 'type', label: 'Печать кода', pose: 'work', text: 'Кот печатает код за ноутбуком.' },
    { key: 'pulse', label: 'Ожидание', pose: 'waiting', text: 'Кот ждёт ответа и слегка пульсирует.' },
    { key: 'shake', label: 'Ошибка', pose: 'failed', text: 'Кот качает головой — что-то сломалось.' },
    { key: 'lean', label: 'Проверка', pose: 'review', text: 'Кот наклоняется к результату и изучает его.' },
    { key: 'wave', label: 'Приветствие', pose: 'wave', text: 'Кот машет лапой.' },
    { key: 'hop', label: 'Прыжок', pose: 'jump', text: 'Кот подпрыгивает от радости.' },
    { key: 'sip', label: 'Пьёт кофе', pose: 'coffee', text: 'Кот поднимает кружку, над ней идёт пар.' },
    { key: 'sway', label: 'Телефон', pose: 'phone', text: 'Кот листает ленту в телефоне.' },
    { key: 'munch', label: 'Ест чипсы', pose: 'chips', text: 'Кот достаёт чипс из пачки и роняет крошки.' },
    { key: 'slurp', label: 'Ест рамен', pose: 'ramen', text: 'Кот ест рамен палочками, от бульона идёт пар.' },
    { key: 'breathe', label: 'Сон', pose: 'sleep', text: 'Кот дремлет, вверх уходят z-z-z.' },
    { key: 'reach', label: 'Открывает окно', pose: 'window', text: 'Кот поднимается и открывает окно.' },
  ];
  // The cat's own life is split into groups: while the agent works, the cat
  // works too; when there is nothing to do, it keeps itself busy — and the
  // groups can be switched off one by one in the studio.
  const ACTIVITY_GROUPS = [
    {
      id: 'busy',
      label: 'Пока агент работает',
      hint: 'Эти позы ставит сам агент: код, проверка, ожидание.',
      locked: true,
      items: [
        { key: 'work', label: 'Печатает код' },
        { key: 'review', label: 'Проверяет результат' },
        { key: 'waiting', label: 'Ждёт ответа' },
        { key: 'failed', label: 'Сердится на ошибку' },
      ],
    },
    {
      id: 'food',
      label: 'Еда и напитки',
      hint: 'Кот ходит покушать, когда агент закончил.',
      items: [
        { key: 'coffee', label: 'Пьёт кофе' },
        { key: 'chips', label: 'Ест чипсы' },
        { key: 'ramen', label: 'Ест рамен' },
      ],
    },
    {
      id: 'rest',
      label: 'Скука и отдых',
      hint: 'Свободное время кота: развлечения и отдых.',
      items: [
        { key: 'yarn', label: 'Играет с клубком' },
        { key: 'phone', label: 'Листает телефон' },
        { key: 'wave', label: 'Машет' },
        { key: 'jump', label: 'Прыгает' },
        { key: 'sleep', label: 'Спит' },
        { key: 'window', label: 'Открывает окно' },
        { key: 'stretch', label: 'Потягивается' },
        { key: 'yawn', label: 'Зевает' },
      ],
    },
  ];
  const FREE_ACTIVITIES = ACTIVITY_GROUPS
    .filter((group) => !group.locked)
    .flatMap((group) => group.items.map((item) => item.key));

  const COSTUMES = [
    { id: 'base', label: 'Базовый вид', text: 'Канонический кот: тёмное худи, наушники и мышка на груди.' },
    { id: 'hoodie', label: 'Худи', text: 'Альтернатива: бордовая толстовка с вшитой мышкой.' },
    { id: 'suit', label: 'Строгий костюм', text: 'Графитовый пиджак, рубашка и галстук.' },
    { id: 'sport', label: 'Спортивный', text: 'Зелёный олимпийский с полосами на рукавах.' },
    { id: 'tank', label: 'Белая майка', text: 'Майка-алкашка: плечи открыты.' },
    { id: 'halloween', label: 'Тыква', text: 'Тыквенный шлем с зелёным шарфом.' },
    { id: 'winter', label: 'Зима', text: 'Вязаная шапка с помпоном, мех и шарф.' },
    { id: 'pirate', label: 'Пират', text: 'Треуголка, повязка на глазу, плащ с перевязью.' },
    { id: 'wizard', label: 'Волшебник', text: 'Колпак со звездой и мантия.' },
  ];

  const readJson = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };

  // Ключ выбора костюма: суффикс версии оставлен — старый ключ хранил
  // выбранный в разработке вид. База — канонический кот в тёмном худи с
  // наушниками, поэтому без сохранённого выбора показывается базовая папка;
  // если у выбранного костюма нет папки на диске, spriteUrl молча вернёт
  // кадры базовой папки.
  const COSTUME_KEY = 'pet-costume-v2';
  const DEFAULT_COSTUME = 'base';

  const settings = {
    volume: Number(localStorage.getItem('pet-volume') ?? 100),
    speed: Number(localStorage.getItem('pet-speed') ?? 100),
    bubble: localStorage.getItem('pet-bubble') !== '0',
    gaze: localStorage.getItem('pet-gaze') !== '0',
    onTop: localStorage.getItem('pet-ontop') !== '0',
    size: localStorage.getItem('pet-size') ?? '320x360',
    costume: localStorage.getItem(COSTUME_KEY) ?? DEFAULT_COSTUME,
    animations: {
      ...Object.fromEntries(ANIMATIONS.map((entry) => [entry.key, true])),
      ...readJson('pet-animations', {}),
    },
    activities: readJson('pet-activities', FREE_ACTIVITIES),
  };

  const applyAnimations = () => {
    for (const entry of ANIMATIONS) {
      document.body.classList.toggle(`no-anim-${entry.key}`, !settings.animations[entry.key]);
    }
  };
  applyAnimations();

  const saveSettings = () => {
    localStorage.setItem('pet-volume', String(settings.volume));
    localStorage.setItem('pet-speed', String(settings.speed));
    localStorage.setItem('pet-bubble', settings.bubble ? '1' : '0');
    localStorage.setItem('pet-gaze', settings.gaze ? '1' : '0');
    localStorage.setItem('pet-ontop', settings.onTop ? '1' : '0');
    localStorage.setItem('pet-size', settings.size);
    // Костюм из батча убран намеренно: батч пишет ВСЕ настройки той копии
    // памяти, из которой его вызвали, и окно со старой копией costume
    // откатывало выбор, сделанный в другом окне (поймано в живом тесте).
    // Костюм меняет только wearCostume и синхронизация storage-событием.
    localStorage.setItem('pet-animations', JSON.stringify(settings.animations));
    localStorage.setItem('pet-activities', JSON.stringify(settings.activities));
    applyAnimations();
  };

  // Единственный способ надеть костюм: обновить память и сразу записать ключ.
  const wearCostume = (id) => {
    settings.costume = String(id ?? DEFAULT_COSTUME);
    localStorage.setItem(COSTUME_KEY, settings.costume);
  };

  // Костюм выбирают в любом из двух окон (панель или окно кота): localStorage —
  // единый источник, событие storage доносит смену до второго окна без
  // перезапуска. Выбранное пользователем всегда важнее дефолта.
  // Остальные настройки доезжают так же: без этого кот на рабочем столе жил
  // бы со старыми скоростью, звуком и занятиями до перезапуска, а при первом
  // же сохранении вернул бы старые значения и в панель.
  const SHARED_KEYS = {
    'pet-volume': (raw) => { settings.volume = Number(raw); },
    'pet-speed': (raw) => { settings.speed = Number(raw); },
    'pet-bubble': (raw) => { settings.bubble = raw !== '0'; },
    'pet-gaze': (raw) => { settings.gaze = raw !== '0'; },
    'pet-animations': () => { Object.assign(settings.animations, readJson('pet-animations', {})); },
    'pet-activities': () => { settings.activities = readJson('pet-activities', settings.activities); },
    'pet-muted': (raw) => { muted = raw === '1'; syncSoundButton(); },
  };
  window.addEventListener('storage', (event) => {
    if (event.newValue === null) return;
    if (event.key === COSTUME_KEY) {
      if (event.newValue === settings.costume) return;
      settings.costume = event.newValue;
    } else if (SHARED_KEYS[event.key]) {
      SHARED_KEYS[event.key](event.newValue);
      applyAnimations();
      if (!settings.bubble) bubble.hidden = true;
    } else {
      return;
    }
    renderFrame(playing);
    window.catStudio?.refresh?.();
  });

  // --- Свободное время кота -------------------------------------------------
  // Когда агенту нечего делать, кот занимается сам: поза выбирается по весу,
  // одна и та же не идёт дважды подряд, после показа действует кулдаун, а
  // смена позы случается раз в 8-20 секунд.
  //
  // Позу ставит главный процесс (cat.state.set): так кот на рабочем столе и
  // кот в панели показывают одно и то же. График общий: время следующей
  // позы лежит в localStorage, а выбор защищён блокировкой — два окна не
  // выберут позу одновременно.
  const BACKGROUND_MIN_MS = 8000;
  const BACKGROUND_MAX_MS = 20000;
  const BACKGROUND_NEXT_KEY = 'pet-background-next';
  const BACKGROUND_LAST_KEY = 'pet-background-last';
  const BACKGROUND_SHOWN_KEY = 'pet-background-shown';
  // У этих поз в настройках есть переключатель анимации.
  const BACKGROUND_ANIMATION = {
    idle: 'bob', work: 'type', waiting: 'pulse', failed: 'shake', review: 'lean',
    wave: 'wave', jump: 'hop', celebrate: 'hop', coffee: 'sip', phone: 'sway',
    chips: 'munch', ramen: 'slurp', sleep: 'breathe', window: 'reach', yarn: 'yarn',
  };
  const backgroundLog = [];
  let backgroundTimer = null;
  let backgroundReturnTimer = null;

  const randomBetween = (min, max) => min + Math.random() * (max - min);

  const readStorage = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : raw;
    } catch {
      return fallback;
    }
  };

  const writeStorage = (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // приватный режим: график просто не переживёт перезапуск
    }
  };

  const backgroundShown = () => {
    try {
      const parsed = JSON.parse(readStorage(BACKGROUND_SHOWN_KEY, '{}'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };

  const backgroundPool = () => FREE_ACTIVITIES.filter((pose) => {
    if (!POSES[pose]) return false;
    if (!settings.activities.includes(pose)) return false;
    const key = BACKGROUND_ANIMATION[pose];
    if (key && settings.animations[key] === false) return false;
    return true;
  });

  // Выбор по весу: тяжёлые позы выпадают чаще. Кулдаун и запрет повтора подряд.
  const pickBackgroundPose = () => {
    const now = Date.now();
    const shown = backgroundShown();
    const last = readStorage(BACKGROUND_LAST_KEY, '');
    const pool = backgroundPool().filter((pose) => {
      if (pose === last) return false;
      const cooldown = POSE_META[pose]?.cooldown ?? 60000;
      return now - (shown[pose] ?? 0) >= cooldown;
    });
    if (!pool.length) return null;
    const weightOf = (pose) => POSE_META[pose]?.weight ?? 1;
    const total = pool.reduce((sum, pose) => sum + weightOf(pose), 0);
    let roll = Math.random() * total;
    for (const pose of pool) {
      roll -= weightOf(pose);
      if (roll <= 0) return pose;
    }
    return pool[pool.length - 1];
  };

  // Кто из двух окон выбирает позу: блокировка не даёт выбрать обеим.
  const claimBackgroundSlot = async () => {
    const take = () => {
      const now = Date.now();
      if (now < Number(readStorage(BACKGROUND_NEXT_KEY, '0'))) return false;
      writeStorage(BACKGROUND_NEXT_KEY, String(now + randomBetween(BACKGROUND_MIN_MS, BACKGROUND_MAX_MS)));
      return true;
    };
    try {
      if (navigator.locks?.request) return await navigator.locks.request('pixel-cat-background', take);
    } catch {
      // блокировки нет — выбираем без неё
    }
    return take();
  };

  const scheduleBackground = (delay) => {
    clearTimeout(backgroundTimer);
    backgroundTimer = setTimeout(() => void runBackground(), delay);
  };

  // Пользователь выбрал позу сам — фоновая активность не должна её сразу
  // перебивать. Держим выбранную позу минуту и откладываем следующий выбор.
  let userHoldUntil = 0;
  const holdBackground = (ms = 60000) => {
    userHoldUntil = Date.now() + ms;
    // Второе окно выбирает позы по тому же расписанию — пусть тоже подождёт.
    writeStorage(BACKGROUND_NEXT_KEY, String(userHoldUntil));
    clearTimeout(backgroundReturnTimer);
    scheduleBackground(ms + randomBetween(BACKGROUND_MIN_MS, BACKGROUND_MAX_MS));
  };

  const runBackground = async () => {
    backgroundTimer = null;
    const now = Date.now();
    if (now < userHoldUntil) {
      scheduleBackground(userHoldUntil - now + 500);
      return;
    }
    const next = Number(readStorage(BACKGROUND_NEXT_KEY, '0'));
    if (now < next) {
      scheduleBackground(next - now);
      return;
    }
    // Агент работает — фоновая поза подождёт.
    if (agentBusy || window.catUi?.isRunning?.()) {
      scheduleBackground(2000);
      return;
    }
    if (!await claimBackgroundSlot()) {
      scheduleBackground(2000);
      return;
    }
    const pose = pickBackgroundPose();
    if (pose) {
      const at = Date.now();
      const shown = backgroundShown();
      shown[pose] = at;
      writeStorage(BACKGROUND_SHOWN_KEY, JSON.stringify(shown));
      writeStorage(BACKGROUND_LAST_KEY, pose);
      backgroundLog.push({ pose, at });
      console.info(`[cat] фоновая поза: ${pose}`);
      void window.cat?.state?.set?.({ pose, message: '' });
      // И обратно в покой, когда поза отыграет.
      clearTimeout(backgroundReturnTimer);
      const cycle = (POSES[pose]?.durations ?? []).reduce((sum, value) => sum + (value || 0), 0) || 2000;
      backgroundReturnTimer = setTimeout(() => {
        if (current === pose) void window.cat?.state?.set?.({ pose: 'idle', message: '' });
      }, Math.min(Math.max(cycle * 2, 3000), 20000));
    }
    scheduleBackground(randomBetween(BACKGROUND_MIN_MS, BACKGROUND_MAX_MS));
  };

  const modal = document.getElementById('modal');
  // Размеры кота (R9): несколько вариантов в обе стороны, выбор сохраняется.
  // Каждый вариант рассчитан на шаг integerScale (0.5/1/1.5/2): кадр 320×320
  // попадает на экран целым числом пикселей и не пересэмплируется.
  const PET_SIZES = [
    { size: '240x320', label: 'S', cat: '160 px' },
    { size: '400x460', label: 'M', cat: '320 px' },
    { size: '560x620', label: 'L', cat: '480 px' },
    { size: '720x780', label: 'XL', cat: '640 px' },
  ];
  const sizePicker = document.getElementById('set-size-picker');
  for (const option of PET_SIZES) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.size = option.size;
    button.textContent = option.label;
    button.title = `${option.size.split('x').join(' × ')} — кот ${option.cat}`;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      settings.size = option.size;
      saveSettings();
      const [w, h] = option.size.split('x').map(Number);
      void win?.update?.({ width: w, height: h }).catch(() => {});
      syncModal();
    });
    sizePicker.appendChild(button);
  }
  // Переходные позы (лечь, проснуться, тормоз) в настройках не нужны.
  const TRANSITION_POSES = new Set(['lie-down', 'wake', 'brake']);
  const buildPosePicker = () => {
    const picker = document.getElementById('set-poses');
    picker.innerHTML = '';
    for (const [pose, spec] of Object.entries(POSES)) {
      if (TRANSITION_POSES.has(pose)) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.pose = pose;
      button.textContent = spec.label;
      button.title = `Поза: ${spec.label}`;
      button.addEventListener('click', () => {
        holdBackground();
        send({ pose, message: '' });
        modal.hidden = true;
      });
      picker.appendChild(button);
    }
    // Кнопки поз в настройках участвуют в общем выделении текущей позы.
    poseButtons = [...document.querySelectorAll('[data-pose]')];
  };
  const openModal = () => {
    modal.hidden = false;
    buildPosePicker();
    syncModal();
  };
  const syncModal = () => {
    document.getElementById('set-sound').textContent = muted ? 'Выкл' : 'Вкл';
    document.getElementById('set-volume').value = String(settings.volume);
    document.getElementById('set-speed').value = String(settings.speed);
    document.getElementById('set-speed-value').textContent = `${settings.speed} %`;
    document.getElementById('set-bubble').textContent = settings.bubble ? 'Вкл' : 'Выкл';
    document.getElementById('set-gaze').textContent = settings.gaze ? 'Вкл' : 'Выкл';
    // The working folder of the agent lives in the main process.
    void window.cat?.settings?.get?.().then((view) => {
      const raw = view?.agent?.workingDir ?? '';
      // The stored path may carry doubled separators from an older version.
      const path = raw.replace(/[\\/]+/g, '\\');
      const label = document.getElementById('set-workdir-path');
      if (label) {
        label.textContent = path || 'не выбрана — агент не сможет работать с файлами';
        label.title = path;
      }
    }).catch(() => {});
    // Show the real window state, not the remembered setting.
    void win?.getState?.().then((state) => {
      if (!state?.window) return;
      document.getElementById('set-on-top').textContent = state.window.alwaysOnTop ? 'Вкл' : 'Выкл';
    }).catch(() => {});
    syncSizePicker();
  };
  // Подсветка размера берётся из реальных bounds окна: размер меняется и
  // пикером, и восстановлением окна — подсветка не должна отставать.
  const syncSizePicker = () => {
    void win?.getState?.().then((state) => {
      if (!state?.window) return;
      const current = `${state.window.width}x${state.window.height}`;
      for (const button of sizePicker.querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button.dataset.size === current));
      }
    }).catch(() => {});
  };
  window.addEventListener('resize', syncSizePicker);
  document.getElementById('modal-close').addEventListener('click', () => { modal.hidden = true; });
  modal.addEventListener('click', (event) => {
    if (event.target === modal) modal.hidden = true;
  });
  document.getElementById('set-sound').addEventListener('click', () => soundButton.click());
  document.getElementById('set-volume').addEventListener('input', (event) => {
    settings.volume = Number(event.target.value);
    saveSettings();
    if (masterGain) masterGain.gain.value = settings.volume / 100;
  });
  document.getElementById('set-speed').addEventListener('input', (event) => {
    settings.speed = Number(event.target.value);
    saveSettings();
    // Скорость применяется на лету: тикер сам пересчитывает кадр.
    const label = document.getElementById('set-speed-value');
    if (label) label.textContent = `${settings.speed} %`;
  });
  document.getElementById('set-bubble').addEventListener('click', (event) => {
    settings.bubble = !settings.bubble;
    saveSettings();
    event.target.textContent = settings.bubble ? 'Вкл' : 'Выкл';
    if (!settings.bubble) bubble.hidden = true;
  });
  document.getElementById('set-gaze').addEventListener('click', (event) => {
    settings.gaze = !settings.gaze;
    saveSettings();
    event.target.textContent = settings.gaze ? 'Вкл' : 'Выкл';
    // Зрачки оверлея рисуются только при включённой настройке: пересветить
    // надо в обе стороны.
    scheduleEyeRedraw();
  });
  document.getElementById('set-workdir')?.addEventListener('click', async () => {
    const picked = await window.cat?.settings?.pickFolder?.().catch(() => null);
    if (!picked) return;
    setStatus(`Рабочая папка: ${picked}`);
    syncModal();
  });
  document.getElementById('set-on-top').addEventListener('click', async (event) => {
    let current = settings.onTop;
    try {
      const state = await win?.getState?.();
      if (state?.window) current = state.window.alwaysOnTop;
    } catch {
      // keep the remembered value
    }
    const next = !current;
    settings.onTop = next;
    saveSettings();
    event.target.textContent = next ? 'Вкл' : 'Выкл';
    void win?.update?.({ alwaysOnTop: next }).catch(() => {});
  });
  document.getElementById('set-minimize').addEventListener('click', () => {
    modal.hidden = true;
    void win?.update?.({ visible: false }).catch(() => {});
  });
  document.getElementById('set-studio')?.addEventListener('click', () => {
    modal.hidden = true;
    window.catStudio?.open('anim');
  });
  document.getElementById('set-api').addEventListener('click', () => {
    modal.hidden = true;
    document.getElementById('apibutton')?.click();
  });
  document.getElementById('set-desktop').addEventListener('click', () => {
    modal.hidden = true;
    desktopButton?.click();
  });
  document.getElementById('set-inline').addEventListener('click', () => {
    modal.hidden = true;
    localStorage.removeItem('pet-desktop');
    void win?.update?.({ mode: 'inline' }).catch(() => {});
  });
  document.getElementById('set-panel').addEventListener('click', () => {
    modal.hidden = true;
    void window.cat?.window?.openPanel?.();
  });
  document.getElementById('set-wininfo').addEventListener('click', () => {
    modal.hidden = true;
    showWindowState();
  });
  document.getElementById('set-sound-test').addEventListener('click', () => playSound('wave'));
  document.getElementById('set-chats').addEventListener('click', () => {
    modal.hidden = true;
    chatsToggle.click();
  });
  document.getElementById('set-log').addEventListener('click', () => {
    modal.hidden = true;
    logToggle.click();
  });
  document.getElementById('set-newchat').addEventListener('click', () => {
    modal.hidden = true;
    void window.catUi?.newSession?.();
  });
  document.getElementById('set-clear').addEventListener('click', () => {
    void send({ clearHistory: true });
    setStatus('Журнал очищен');
  });

  const showWindowState = () => {
    if (!win?.getState) {
      setBubble('Хост не отдаёт состояние окна');
      return;
    }
    win.getState()
      .then((state) => {
        badge.title = `Окно: ${JSON.stringify(state)}`;
        setBubble(`Окно: ${JSON.stringify(state).slice(0, 240)}`);
      })
      .catch((error) => {
        badge.title = `Ошибка окна: ${error?.message ?? 'неизвестно'}`;
        setBubble(`Ошибка окна: ${error?.message ?? 'неизвестно'}`);
      });
  };

  // --- Quick commands ---------------------------------------------------------
  for (const button of document.querySelectorAll('[data-quick]')) {
    button.addEventListener('click', () => {
      const pose = button.dataset.quick;
      const say = QUICK_SAY[pose];
      if (!say) return;
      holdBackground();
      send({ pose, message: say });
      setStatus(`Команда: ${say}`);
    });
  }

  // --- Dragging the popped-out window ---------------------------------------
  // The grip bar uses the native drag region; dragging the pet itself moves the
  // window through the Host handle. Arrow keys always work as a fallback.
  let drag = null;
  let moveMode = false;
  const startDrag = (event) => {
    if (event.button !== 0) return;
    // Native drag region owns the movement in compact mode (see styles.css).
    if (document.body.classList.contains('compact')) return;
    if (event.target.closest('button, input, textarea, .ctx-menu, .log')) return;
    if (!moveMode && event.target.closest('.bubble')) return;
    if (!win?.update) return;
    const begin = (origin) => {
      drag = {
        pointerId: event.pointerId,
        fromX: event.clientX,
        fromY: event.clientY,
        winX: origin.x,
        winY: origin.y,
      };
      try {
        document.body.setPointerCapture(event.pointerId);
      } catch {
        // capture is optional
      }
    };
    if (windowPos) {
      begin(windowPos);
      return;
    }
    // Not a popped-out window (or the position is not known yet): nothing to move.
    void refreshWindowState();
  };
  document.addEventListener('pointerdown', startDrag);
  document.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const x = Math.round(drag.winX + (event.clientX - drag.fromX));
    const y = Math.round(drag.winY + (event.clientY - drag.fromY));
    windowPos = { x, y };
    win.update({ x, y }).catch((error) => {
      const code = error && typeof error === 'object' && 'message' in error ? error.message : '';
      setStatus(`Перетаскивание не удалось: ${code || 'ошибка'}`, 8000);
      drag = null;
    });
  });
  const endDrag = () => {
    drag = null;
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  const win = window.mcode?.miniapp?.window;

  const soundButton = document.getElementById('sound');
  const syncSoundButton = () => {
    soundButton.setAttribute('aria-pressed', String(!muted));
    soundButton.setAttribute('aria-label', muted ? 'Звук выключен' : 'Звук включён');
    soundButton.title = muted ? 'Звук выключен' : 'Звук включён';
    soundButton.style.opacity = muted ? '0.45' : '1';
    for (const wave of soundButton.querySelectorAll('.wave')) wave.style.display = muted ? 'none' : '';
  };
  soundButton.addEventListener('click', () => {
    muted = !muted;
    localStorage.setItem('pet-muted', muted ? '1' : '0');
    syncSoundButton();
    if (!muted) playSound('wave');
    status.textContent = muted ? 'Звук выключен' : 'Звук включён';
  });
  syncSoundButton();

  const syncWindowMode = (mode) => {
    document.body.classList.toggle('compact', mode === 'window');
    applyPetScale();
  };

  // The mascot lives on the desktop; the in-app panel stays as the full view.
  // The button is a switch: it shows the mascot on the desktop and hides it again.
  const desktopButton = document.getElementById('popout');
  const syncDesktopButton = (state) => {
    if (!state || !desktopButton) return;
    desktopButton.textContent = state.petVisible ? 'Убрать кота' : 'Кот на рабочем столе';
    desktopButton.title = state.petVisible
      ? 'Спрятать кота с рабочего стола'
      : 'Показать кота отдельным окном поверх всех программ';
  };

  let windowPos = null;
  const refreshWindowState = () => {
    if (!win?.getState) return Promise.resolve(null);
    return win.getState()
      .then((state) => {
        if (state?.mode === 'window' && state.window) {
          windowPos = {
            x: state.window.x ?? state.window.bounds?.x ?? 0,
            y: state.window.y ?? state.window.bounds?.y ?? 0,
          };
        }
        return state;
      })
      .catch(() => null);
  };
  if (win?.getState) {
    win.getState()
      .then((state) => {
        syncWindowMode(state?.mode);
        syncDesktopButton(state);
        if (state?.mode === 'window') {
          void refreshWindowState();
          // A desktop mascot must stay above other windows.
          settings.onTop = true;
          saveSettings();
          void win?.update?.({ alwaysOnTop: true }).catch(() => {});
        } else if (localStorage.getItem('pet-desktop') === '1') {
          // The mascot lives on the desktop: come back there after a runtime restart.
          void popOut();
        }
      })
      .catch(() => {});
  }
  win?.onDidChangeState?.((next) => {
    syncWindowMode(next?.mode);
    // The mascot window appears and disappears on its own — the switch has to
    // follow it, otherwise the label lies about what is on the screen.
    syncDesktopButton(next);
    if (next?.mode === 'window') void refreshWindowState();
    // Размер окна мог измениться с другой стороны — подсветка пикера
    // перечитывает реальные bounds.
    syncSizePicker();
  });

  const popOut = async () => {
    if (!win?.update) {
      setStatus('Этот хост не умеет открывать отдельное окно');
      return;
    }
    localStorage.setItem('pet-desktop', '1');
    try {
      // Размер не навязываем: окно помнит свой размер (в том числе ручной)
      // в настройках главного процесса, и выбор пикера уже там.
      await win.update({ mode: 'window', alwaysOnTop: true });
      setStatus('Кот теперь на рабочем столе');
    } catch {
      setStatus('Не удалось открыть окно');
    }
  };

  // The mascot lives on the desktop; the in-app panel stays as the full view.
  // The button is a switch: it shows the mascot on the desktop and hides it again.
  desktopButton.addEventListener('click', async () => {
    const current = await win?.getState?.().catch(() => null);
    if (current?.petVisible) {
      await win?.update?.({ visible: false });
      setStatus('Кот убран с рабочего стола');
    } else {
      await popOut();
    }
    const next = await win?.getState?.().catch(() => null);
    syncDesktopButton(next);
  });
  void win?.getState?.().then(syncDesktopButton).catch(() => {});
  // The gear opens the ordinary settings; the studio with the animations and
  // the costumes is one step deeper, behind a button in the settings.
  document.getElementById('petsettings').addEventListener('click', () => openModal());
  // В отдельном окне кота шапки нет: там настройки открывает шестерёнка в углу.
  document.getElementById('petgear').addEventListener('click', () => openModal());
  // Крестик в мини-окне кота: закрывает настройки и прячет кота с рабочего
  // стола, запоминая, что после перезапуска окно не должно всплывать снова.
  document.getElementById('petclose')?.addEventListener('click', async (event) => {
    event.stopPropagation();
    modal.hidden = true;
    localStorage.removeItem('pet-desktop');
    try {
      await win?.update?.({ mode: 'inline', visible: false });
    } catch {
      // окно всё равно должно остаться управляемым; ошибку IPC не показываем
    }
    const next = await win?.getState?.().catch(() => null);
    syncDesktopButton(next);
  });
  const posesToggle = document.getElementById('posetoggle');
  const posesBlock = document.getElementById('poses');
  posesBlock.hidden = posesToggle.getAttribute('aria-pressed') !== 'true';
  posesToggle.addEventListener('click', () => {
    const open = posesToggle.getAttribute('aria-pressed') !== 'true';
    posesToggle.setAttribute('aria-pressed', String(open));
    posesBlock.hidden = !open;
  });

  // The handle in the corner is the way back to the panel: from the desktop
  // mascot it opens the agent window, even if it was closed before.
  document.getElementById('handle').addEventListener('click', (event) => {
    event.stopPropagation();
    void window.cat?.window?.openPanel?.();
  });

  // Voice input lives in agent-ui.js: the microphone is captured as raw PCM,
  // cut into utterances and transcribed through the speech-to-text API.

  // The studio owns the animations and the costumes: it reads the sprite
  // inventory from the main process, registers the poses that are not in the
  // code and shows live previews.
  //
  // Сначала подтягиваем манифест: кадры и длительности поз берутся из него,
  // иначе кот и студия смотрели бы на разные наборы кадров.
  void loadManifest().then(() => {
    window.catStudio?.init({
      poses: POSES,
      animations: ANIMATIONS,
      activities: ACTIVITY_GROUPS,
      costumes: COSTUMES,
      settings,
      saveSettings,
      wearCostume,
      applyPose: (pose) => {
        holdBackground();
        send({ pose, message: '' });
      },
      repaint: () => {
        renderFrame(playing);
      },
      openModal,
    });

    // `--open=studio` opens the animation studio straight away.
    const startupParams = new URLSearchParams(location.search);
    if (startupParams.get('open') === 'studio') {
      window.catStudio?.open(startupParams.get('tab') === 'costume' ? 'costume' : 'anim');
    }
  });

  // Первый кадр и тикер анимации.
  startPose('idle');
  ensureTicker();
  scheduleBackground(randomBetween(BACKGROUND_MIN_MS, BACKGROUND_MAX_MS));

  // `--open=pet` открывает настройки кота сразу — но только после разбора
  // скрипта: syncModal читает win, который объявлен выше по потоку, и вызов
  // в середине скрипта падал с ReferenceError (TDZ), убивая стартап.
  if (new URLSearchParams(location.search).get('open') === 'pet') openModal();

  // Мост для проверок: чем кот занят и какие фоновые позы были.
  window.catPoses = {
    log: backgroundLog,
    state: () => ({
      current,
      playing,
      frame: currentFrames.length ? currentFrames[frameIndex % currentFrames.length] : null,
      durations: currentDurations,
      elapsed: Math.round(frameElapsed),
      speed: settings.speed,
    }),
    // Взгляд (R6): якоря поз, состояние зрачков и тестовый доступ — якоря
    // приезжают из манифеста от дизайнеров, а проверять механизм надо уже
    // сейчас, до их волны.
    gaze: () => ({
      pose: playing,
      anchored: Boolean(POSE_EYES[playing]),
      anchors: POSE_EYES[playing] ?? null,
      pointer: gazePointer,
      gazeEnabled: settings.gaze,
      colors: { ...GAZE_COLORS },
    }),
    setEyeAnchors: (map) => {
      for (const [pose, anchors] of Object.entries(map ?? {})) {
        const eye = anchors?.eye ?? anchors;
        if (eye && [eye.x1, eye.y1, eye.x2, eye.y2, eye.r].every((value) => Number.isFinite(value))) {
          POSE_EYES[pose] = { eye, eyeFrames: anchors?.eyeFrames ?? null };
        } else {
          delete POSE_EYES[pose];
        }
      }
      paintSprite();
    },
  };

  cat.state.onChange((next) => {
    try {
      apply(next);
    } catch (error) {
      console.error(`[cat] состояние не применилось: ${error?.message ?? error}`);
    }
  });
  // Окно могло открыться или перезагрузиться посреди работы агента.
  void cat.state.get().then(apply).catch(() => {});
