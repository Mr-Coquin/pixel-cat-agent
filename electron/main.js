'use strict';

const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { fileURLToPath } = require('node:url');

const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  screen,
  desktopCapturer,
  shell,
  dialog,
  session,
  nativeImage,
} = require('electron');

const { SettingsStore } = require('./settings');
const { createTools, resolveInside } = require('./agent/tools');
const { runAgent, SessionStore } = require('./agent/loop');
const { createProvider, listProviders, ApiError } = require('./agent/providers');

const RENDERER = path.join(__dirname, '..', 'renderer');
const ASSETS = path.join(RENDERER, 'assets');

/** Windows paths are case-insensitive: `d:\\` and `D:\\` are the same folder. */
function isInsideFolder(folder, target) {
  const normal = (value) => {
    const full = path.resolve(value);
    return process.platform === 'win32' ? full.toLowerCase() : full;
  };
  return normal(target).startsWith(normal(folder) + path.sep);
}

/**
 * True only for the pages of the bundled renderer folder. A lookalike such as
 * `file://server/renderer/index.html` or a stray `renderer` folder elsewhere
 * must not get the bridge, so the path itself is compared, not a substring.
 */
function isAppUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:' || parsed.host) return false;
    return isInsideFolder(RENDERER, fileURLToPath(parsed));
  } catch {
    return false;
  }
}

/**
 * The windows only ever show the bundled renderer. A link or a redirect must
 * not turn a window with the `window.cat` bridge into a browser for a remote
 * page: web addresses open in the system browser, everything else is refused.
 */
function hardenWindow(win) {
  const contents = win.webContents;
  const openOutside = (url) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  };
  contents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    openOutside(url);
  });
  contents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  reviveOnCrash(contents);
}

/** A crashed renderer leaves an empty window: load the page again, but not in a loop. */
function reviveOnCrash(contents) {
  let crashes = [];
  contents.on('render-process-gone', (_event, details) => {
    console.error(`[pixel-cat] процесс окна завершился: ${details.reason} (${details.exitCode})`);
    if (quitting || details.reason === 'clean-exit') return;
    crashes = [...crashes.filter((at) => Date.now() - at < 60_000), Date.now()];
    if (crashes.length > 3) return;
    setTimeout(() => {
      if (!contents.isDestroyed()) contents.reload();
    }, 500);
  });
}

// Files the agent may have written are opened by the user, so only documents and
// media are opened. Everything else — programs, scripts, shortcuts, documents
// with macros — is shown in the folder: a list of the dangerous extensions is
// never complete.
const SAFE_TO_OPEN = /\.(txt|md|log|csv|tsv|json|xml|ya?ml|ini|pdf|rtf|docx|xlsx|pptx|odt|ods|odp|png|jpe?g|gif|webp|bmp|wav|mp3|ogg|m4a|mp4|webm|mkv)$/i;

// The profile folder is named after the program, not after the npm package:
// %APPDATA%/Пиксельный кот. The installed app and the dev build share it, so
// the API key is entered once.
app.setName('Пиксельный кот');

/** Startup switches: `--open=pet` opens the desktop mascot, `--open=api` the API dialog. */
const startupArg = (process.argv.find((arg) => arg.startsWith('--open=')) ?? '').split('=')[1] ?? '';
/** `--smoke=текст` sends one message to the agent at startup — used to check the whole stack. */
const smokeArg = (process.argv.find((arg) => arg.startsWith('--smoke=')) ?? '').slice('--smoke='.length);
/**
 * A packaged app has no console, so `--log=путь` mirrors everything into a file.
 * Without it the messages are simply lost.
 */
const logArg = (process.argv.find((arg) => arg.startsWith('--log=')) ?? '').slice('--log='.length);

if (logArg) {
  try {
    const stream = fs.createWriteStream(logArg, { flags: 'a' });
    const mirror = (level, original) => (...args) => {
      original(...args);
      try {
        stream.write(`[${new Date().toISOString()}] ${level} ${args.map((value) => String(value)).join(' ')}\n`);
      } catch {
        // the log is a convenience, never a reason to stop the app
      }
    };
    console.log = mirror('INFO', console.log.bind(console));
    console.error = mirror('ERROR', console.error.bind(console));
  } catch {
    // no log file — the app still works, it just stays quiet
  }
}

/** Shared mascot state — one copy for the panel and the desktop window. */
const state = {
  pose: 'idle',
  message: '',
  history: [],
  chats: [],
};

let settingsStore = null;
let sessionStore = null;
let tools = null;
let mainWindow = null;
let petWindow = null;
let tray = null;
let quitting = false;
const agentRuns = new Map(); // requestId -> AbortController
const busySessions = new Set(); // dialogs that are being answered right now

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function broadcast(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

/**
 * The state for the windows. The journal can be long and the pose changes every
 * few seconds, so the lists are sent only when they have changed.
 */
function stateView({ lists }) {
  const view = { pose: state.pose, message: state.message, busy: agentRuns.size > 0 };
  return lists ? { ...view, history: state.history, chats: state.chats } : view;
}

function mergeState(patch) {
  if (!patch || typeof patch !== 'object') return stateView({ lists: true });
  const lists = Array.isArray(patch.history) || Array.isArray(patch.chats) || patch.clearHistory === true;
  if (patch.clearHistory === true) state.history = [];
  if (typeof patch.pose === 'string') state.pose = patch.pose;
  if (typeof patch.message === 'string') state.message = patch.message;
  if (Array.isArray(patch.history)) state.history = patch.history.slice(-200);
  if (Array.isArray(patch.chats)) state.chats = patch.chats.slice(-50);
  const view = stateView({ lists });
  broadcast('state:changed', view);
  return view;
}

function petBounds() {
  if (!petWindow || petWindow.isDestroyed()) return null;
  return petWindow.getBounds();
}

/**
 * The display that owns the window is picked by its centre, not by its
 * top-left corner: a window being dragged across monitors spends time half on
 * each display, and a clamp that follows the corner kept snapping the cat back
 * to the first monitor (R7).
 */
function displayForBounds(bounds) {
  return screen.getDisplayNearestPoint({
    x: Math.round(bounds.x + bounds.width / 2),
    y: Math.round(bounds.y + bounds.height / 2),
  });
}

function clampIntoDisplay(display, x, y, width, height) {
  const area = display.workArea;
  const maxX = Math.max(area.x, area.x + area.width - width);
  const maxY = Math.max(area.y, area.y + area.height - height);
  return {
    x: Math.max(area.x, Math.min(Math.round(x), maxX)),
    y: Math.max(area.y, Math.min(Math.round(y), maxY)),
  };
}

/** Keeps the mascot fully inside the work area of the display it is on. */
function clampPetPosition(x, y, width, height) {
  return clampIntoDisplay(displayForBounds({ x, y, width, height }), x, y, width, height);
}

/** Distance from a point to a work area: 0 when the point is inside it. */
function distanceToDisplay(display, point) {
  const area = display.workArea;
  const dx = Math.max(area.x - point.x, point.x - (area.x + area.width), 0);
  const dy = Math.max(area.y - point.y, point.y - (area.y + area.height), 0);
  return Math.hypot(dx, dy);
}

function nearestDisplayToPoint(displays, point) {
  let best = null;
  let bestDistance = Infinity;
  for (const display of displays) {
    const distance = distanceToDisplay(display, point);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = display;
    }
  }
  return best ?? screen.getPrimaryDisplay();
}

/** The gap between two work areas: 0 when they touch or overlap. */
function rectDistance(a, b) {
  const dx = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width), 0);
  const dy = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height), 0);
  return Math.hypot(dx, dy);
}

function nearestDisplayToRect(displays, rect, exceptId) {
  let best = null;
  let bestDistance = Infinity;
  for (const display of displays) {
    if (display.id === exceptId) continue;
    const distance = rectDistance(rect, display.workArea);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = display;
    }
  }
  return best ?? screen.getPrimaryDisplay();
}

/**
 * Remembers where the mascot lives: the coordinates AND the display. Without
 * the display the next start would move the cat back after the monitors were
 * rearranged (R7).
 */
function rememberPetPosition() {
  if (!petWindow || petWindow.isDestroyed()) return;
  const bounds = petWindow.getBounds();
  const display = displayForBounds(bounds);
  settingsStore.set({ window: { x: bounds.x, y: bounds.y, displayId: display.id } });
}

/**
 * The window state is asked for by a specific renderer: the mascot window
 * reports mode "window", the control panel reports "inline". Both get the real
 * state of the mascot window, so the panel can show whether it is on top or
 * click-through.
 */
function windowState(sender) {
  const bounds = petBounds();
  const settings = settingsStore.get();
  const isPetWindow = Boolean(
    sender && petWindow && !petWindow.isDestroyed() && sender.id === petWindow.webContents.id,
  );
  return {
    mode: isPetWindow ? 'window' : 'inline',
    petVisible: Boolean(petWindow && !petWindow.isDestroyed() && petWindow.isVisible()),
    window: {
      alwaysOnTop: settings.window.alwaysOnTop,
      width: bounds?.width ?? (Number(settings.window.size.split('x')[0]) || 320),
      height: bounds?.height ?? (Number(settings.window.size.split('x')[1]) || 360),
      x: bounds?.x ?? settings.window.x ?? 0,
      y: bounds?.y ?? settings.window.y ?? 0,
    },
  };
}

/**
 * Lists the sprite files. The renderer cannot read the disk, so the studio gets
 * the inventory of the assets folder from here: which frames exist, which
 * costume folders are there and whether a manifest was written.
 */
function listAssetFiles(dir, prefix = '') {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listAssetFiles(path.join(dir, entry.name), relative));
    else out.push(relative);
  }
  return out;
}

function readAssetManifest() {
  try {
    const raw = fs.readFileSync(path.join(ASSETS, 'manifest.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function broadcastWindowState() {
  // Every window gets its own mode: the mascot reports "window", the panel "inline".
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send('window:state', windowState(win.webContents));
  }
}

function trayIcon() {
  const candidate = path.join(ASSETS, 'idle_0.png');
  if (fs.existsSync(candidate)) {
    const image = nativeImage.createFromPath(candidate);
    if (!image.isEmpty()) return image.resize({ width: 16, height: 16 });
  }
  return nativeImage.createEmpty();
}

/** Forwards renderer errors to the terminal so a broken UI is visible. */
function attachRendererLogging(webContents, label) {
  webContents.on('console-message', (...args) => {
    const event = args[0];
    const isEventObject = Boolean(event && typeof event === 'object' && 'level' in event);
    const level = isEventObject ? event.level : args[1];
    const message = isEventObject ? event.message : args[2];
    const source = isEventObject ? event.sourceId : args[4];
    // Electron reports the level as a number in the old signature and as a
    // string ('error', 'warning', 'info', 'debug') in the new one.
    const noisy = typeof level === 'string'
      ? ['error', 'warning', 'info'].includes(level)
      : Number(level) >= 1;
    if (noisy) console.log(`[${label}] ${message}${source ? ` (${source})` : ''}`);
  });
  webContents.on('did-fail-load', (_event, code, description) => {
    console.error(`[${label}] интерфейс не загрузился: ${code} ${description}`);
  });
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

function createMainWindow() {
  // The panel follows the screen: on a large monitor it opens big, on a small
  // one it stays usable.
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1500, Math.max(980, Math.round(area.width * 0.62)));
  const height = Math.min(1000, Math.max(680, Math.round(area.height * 0.74)));

  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: 720,
    minHeight: 520,
    backgroundColor: '#10131a',
    title: 'Пиксельный кот — агент',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  const query = {};
  if (startupArg === 'api') query.open = 'api';
  if (startupArg === 'studio') query.open = 'studio';
  if (startupArg === 'studio-costume') {
    query.open = 'studio';
    query.tab = 'costume';
  }
  // The panel smoke belongs to the mascot window, so it is not passed here.
  if (smokeArg && smokeArg !== 'panel') query.smoke = smokeArg;
  hardenWindow(mainWindow);
  mainWindow.loadFile(path.join(RENDERER, 'index.html'), { query });
  attachRendererLogging(mainWindow.webContents, 'renderer');
  // Closing the panel only hides it: the cat stays on the desktop and the tray
  // icon brings the panel back. Quitting happens through the tray menu.
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/** Shows the panel; `section` ('api') also opens that dialog in it. */
function openPanel(section) {
  const fresh = !mainWindow || mainWindow.isDestroyed();
  if (fresh) createMainWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (section === 'api') {
    const send = () => mainWindow.webContents.send('panel:open', 'api');
    if (fresh || mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', send);
    else send();
  }
  return true;
}

function createPetWindow() {
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.show();
    petWindow.focus();
    return petWindow;
  }
  const settings = settingsStore.get();
  const [width, height] = String(settings.window.size).split('x').map(Number);
  const windowWidth = width || 320;
  const windowHeight = height || 360;
  // Where the cat wakes up: the remembered display comes first. A display that
  // no longer exists hands the cat over to the nearest one — not silently to
  // whatever display comes first (R7).
  const displays = screen.getAllDisplays();
  const savedDisplay = displays.find((item) => item.id === settings.window.displayId);
  let place;
  if (Number.isFinite(settings.window.x) && Number.isFinite(settings.window.y)) {
    const display = savedDisplay
      ?? nearestDisplayToPoint(displays, { x: settings.window.x, y: settings.window.y });
    place = clampIntoDisplay(display, settings.window.x, settings.window.y, windowWidth, windowHeight);
  } else {
    // First run: park the mascot in the bottom right corner of the desktop.
    const primary = screen.getPrimaryDisplay();
    const area = primary.workArea;
    place = clampIntoDisplay(
      primary,
      area.x + area.width - windowWidth - 40,
      area.y + area.height - windowHeight - 40,
      windowWidth,
      windowHeight,
    );
  }
  petWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    x: place.x,
    y: place.y,
    minWidth: 220,
    minHeight: 240,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: settings.window.alwaysOnTop,
    title: 'Пиксельный кот',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  petWindow.setAlwaysOnTop(Boolean(settings.window.alwaysOnTop), 'screen-saver');
  petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  // While the user drags the window, the position is theirs to choose: the
  // clamp runs only once the drag ends. A clamp on every intermediate move
  // kept the window from ever crossing over to a second monitor (R7).
  petWindow.on('moved', () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    const bounds = petWindow.getBounds();
    const fixed = clampPetPosition(bounds.x, bounds.y, bounds.width, bounds.height);
    if (fixed.x !== bounds.x || fixed.y !== bounds.y) {
      petWindow.setPosition(fixed.x, fixed.y);
    }
    rememberPetPosition();
  });

  // A window resized by hand is remembered, so the clamp stays in step with it.
  // The event comes on every pixel of the drag, and each save rewrites the
  // settings file, so only the final size is written.
  let resizeTimer = null;
  const rememberSize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = null;
    if (!petWindow || petWindow.isDestroyed()) return;
    const bounds = petWindow.getBounds();
    settingsStore.set({ window: { size: `${bounds.width}x${bounds.height}` } });
  };
  petWindow.on('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(rememberSize, 300);
  });
  petWindow.on('close', () => {
    if (resizeTimer) rememberSize();
  });
  const petQuery = { mode: 'window' };
  // `--open=pet` opens the mascot settings in the mascot window itself, not
  // in the panel: the settings modal now works in compact mode.
  if (startupArg === 'pet') petQuery.open = 'pet';
  if (smokeArg === 'panel') petQuery.smoke = 'panel';
  hardenWindow(petWindow);
  petWindow.loadFile(path.join(RENDERER, 'index.html'), { query: petQuery });
  attachRendererLogging(petWindow.webContents, 'pet');
  petWindow.on('closed', () => {
    petWindow = null;
    broadcastWindowState();
  });
  petWindow.webContents.once('did-finish-load', () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    petWindow.webContents.send('state:changed', stateView({ lists: true }));
    petWindow.webContents.send('window:state', windowState(petWindow.webContents));
  });
  return petWindow;
}

/**
 * Resizes the mascot window. A transparent window on Windows refuses to
 * shrink through setSize — it only grows (a layered-window quirk, verified
 * on Electron 38), while the renderer's resizeTo works in both directions.
 * Hence the fallback: the direct call first, then the renderer.
 */
async function resizePetWindow(width, height) {
  petWindow.setSize(width, height);
  // The native resize settles asynchronously, and a shrink needs the
  // renderer fallback (see the comment above): poll until the bounds match,
  // so a state broadcast never carries stale bounds.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const applied = petWindow.getBounds();
    if (applied.width === width && applied.height === height) return;
    await petWindow.webContents.executeJavaScript(
      `window.resizeTo(${Math.round(width)}, ${Math.round(height)})`,
    ).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function applyWindowPatch(patch) {
  if (!patch || typeof patch !== 'object') return windowState();
  const settings = settingsStore.get();

  if (patch.mode === 'window') {
    createPetWindow();
  } else if (patch.mode === 'inline') {
    if (petWindow && !petWindow.isDestroyed()) petWindow.hide();
  }

  if (patch.visible === false) {
    if (petWindow && !petWindow.isDestroyed()) petWindow.hide();
  } else if (patch.visible === true) {
    if (petWindow && !petWindow.isDestroyed()) petWindow.show();
  }

  if (typeof patch.alwaysOnTop === 'boolean') {
    settings.window.alwaysOnTop = patch.alwaysOnTop;
    settingsStore.set({ window: { alwaysOnTop: patch.alwaysOnTop } });
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.setAlwaysOnTop(patch.alwaysOnTop, patch.alwaysOnTop ? 'screen-saver' : 'normal');
    }
  }

  if (patch.width || patch.height) {
    const size = settings.window.size.split('x').map(Number);
    const width = Math.round(patch.width || size[0] || 320);
    const height = Math.round(patch.height || size[1] || 360);
    settingsStore.set({ window: { size: `${width}x${height}` } });
    if (petWindow && !petWindow.isDestroyed()) {
      // Await the resize: the picker below reads the real bounds right after
      // update() resolves, and a stale highlight lingers until the next open.
      await resizePetWindow(width, height).catch(() => {});
      // A grown window keeps its top-left corner and can hang off the
      // edge of the display — bring it back inside.
      const bounds = petWindow.getBounds();
      const fixed = clampPetPosition(bounds.x, bounds.y, bounds.width, bounds.height);
      if (fixed.x !== bounds.x || fixed.y !== bounds.y) {
        petWindow.setPosition(fixed.x, fixed.y);
      }
      rememberPetPosition();
    }
  }

  if (typeof patch.x === 'number' || typeof patch.y === 'number') {
    const bounds = petBounds() ?? { x: 0, y: 0, width: 320, height: 360 };
    const place = clampPetPosition(
      patch.x ?? bounds.x,
      patch.y ?? bounds.y,
      bounds.width,
      bounds.height,
    );
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.setPosition(place.x, place.y);
      rememberPetPosition();
    } else {
      settingsStore.set({ window: { x: place.x, y: place.y } });
    }
  }

  broadcastWindowState();
  return windowState();
}

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

/** The folder is asked for on every call, so a change in the settings applies at once. */
function setupTools() {
  tools = createTools({
    getRoot: () => settingsStore.get().agent.workingDir,
    onPetState: async ({ pose, message }) => {
      mergeState({ pose, message });
    },
  });
}

/** The final pose of a turn is shown for a while, then the cat goes back to its own life. */
let restTimer = null;
function restAfter(pose, ms = 15_000) {
  clearTimeout(restTimer);
  restTimer = setTimeout(() => {
    if (state.pose === pose && agentRuns.size === 0) mergeState({ pose: 'idle', message: '' });
  }, ms);
}

async function handleAgentRun(payload, sender) {
  const requestId = String(payload?.requestId || `req-${Date.now()}`);
  const settings = settingsStore.get();
  if (!settings.api.apiKey) {
    throw new ApiError('Сначала укажи ключ API в настройках.', { code: 'NO_KEY' });
  }
  const sessionId = String(payload?.sessionId || `s-${Date.now()}`);
  // Two turns of one dialog at once would overwrite each other in the file.
  if (busySessions.has(sessionId)) {
    throw new ApiError('Этот диалог ещё отвечает — дождитесь ответа или нажмите «Стоп».', { code: 'BUSY' });
  }
  const session = sessionStore.load(sessionId);
  busySessions.add(sessionId);
  const controller = new AbortController();
  agentRuns.set(requestId, controller);
  // While the agent works, the cat sits at the laptop.
  mergeState({ pose: 'work', message: 'Пишу код' });

  const onEvent = (event) => {
    if (sender && !sender.isDestroyed()) {
      sender.send('agent:event', { requestId, sessionId, event: { ...event, sessionId } });
    }
  };

  try {
    const result = await runAgent({
      settings,
      tools,
      session,
      text: payload?.text ?? '',
      onEvent,
      signal: controller.signal,
    });
    sessionStore.save(session);
    const finalText = result.text || '';
    if (finalText) {
      mergeState({ history: [...state.history, { role: 'user', text: String(payload?.text ?? '') }, { role: 'pet', text: finalText }] });
      broadcast('chat:message', { role: 'assistant', text: finalText, at: Date.now(), sessionId, origin: requestId });
    }
    agentRuns.delete(requestId);
    // The agent may have set the final pose with its own message
    // (set_pet_state): only the working pose is replaced.
    if (state.pose === 'work') mergeState({ pose: 'celebrate', message: 'Готово' });
    else mergeState({});
    return { sessionId, text: finalText };
  } catch (error) {
    agentRuns.delete(requestId);
    if (controller.signal.aborted) {
      // «Стоп» is not a failure: what has been done stays in the dialog.
      sessionStore.save(session);
      mergeState({ pose: 'idle', message: 'Остановлено' });
    } else {
      mergeState({ pose: 'failed', message: 'Что-то сломалось' });
    }
    throw error;
  } finally {
    busySessions.delete(sessionId);
    if (['celebrate', 'failed'].includes(state.pose)) restAfter(state.pose);
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

/** The bridge answers only the pages of the app itself. */
function handle(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isAppUrl(event.senderFrame?.url ?? '')) throw new Error('Запрос не из окна приложения.');
    return listener(event, ...args);
  });
}

/** Sprites of an installed app never change, so the disk is read once. */
let assetIndex = null;
function readAssetIndex() {
  if (assetIndex) return assetIndex;
  const index = { files: listAssetFiles(ASSETS), manifest: readAssetManifest() };
  if (app.isPackaged) assetIndex = index;
  return index;
}

function recordingsDir() {
  return path.join(app.getPath('userData'), 'Записи');
}

/** Letters of any alphabet stay: «отчёт.md» must not turn into «_.md». */
function attachmentName(raw) {
  const name = path.basename(String(raw ?? ''))
    .replace(/[^\p{L}\p{N}._\- ()]+/gu, '_')
    .replace(/^[. ]+|[. ]+$/g, '');
  return name || 'file.txt';
}

/** Writes the file under a free name: an attachment never replaces a file of the user. */
async function writeNewFile(folder, name, bytes) {
  const { name: stem, ext } = path.parse(name);
  for (let index = 1; index <= 999; index += 1) {
    const candidate = index === 1 ? name : `${stem} (${index})${ext}`;
    try {
      await fsp.writeFile(path.join(folder, candidate), bytes, { flag: 'wx' });
      return candidate;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('В рабочей папке слишком много файлов с таким именем.');
}

function registerIpc() {
  handle('state:get', () => stateView({ lists: true }));
  handle('state:set', (_event, patch) => mergeState(patch));

  handle('settings:get', () => settingsStore.publicView());
  handle('settings:set', (_event, patch) => {
    settingsStore.set(patch ?? {});
    broadcast('settings:changed', settingsStore.publicView());
    return settingsStore.publicView();
  });
  handle('settings:apiKey', (_event, apiKey) => {
    settingsStore.set({ api: { apiKey: String(apiKey ?? '') } });
    broadcast('settings:changed', settingsStore.publicView());
    return settingsStore.publicView();
  });

  handle('assets:list', () => readAssetIndex());

  // The agent works in one folder — the user picks it, and the choice is
  // remembered with the rest of the settings.
  handle('settings:pickFolder', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(owner, {
      title: 'Рабочая папка агента',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: settingsStore.get().agent.workingDir || undefined,
    });
    if (result.canceled || !result.filePaths?.length) return null;
    const workingDir = result.filePaths[0];
    settingsStore.set({ agent: { workingDir } });
    broadcast('settings:changed', settingsStore.publicView());
    return workingDir;
  });

  handle('agent:run', (event, payload) => handleAgentRun(payload, event.sender));
  handle('agent:stop', (_event, requestId) => {
    const controller = agentRuns.get(String(requestId));
    if (controller) {
      controller.abort();
      agentRuns.delete(String(requestId));
      return true;
    }
    return false;
  });
  handle('agent:newSession', () => {
    const id = `s-${Date.now()}`;
    const session = { id, title: 'Новый диалог', messages: [], createdAt: Date.now() };
    sessionStore.save(session);
    return { sessionId: id };
  });
  handle('agent:sessions', () => sessionStore.list());
  handle('agent:history', (_event, sessionId) => sessionStore.load(String(sessionId)).messages ?? []);
  handle('agent:reset', (_event, sessionId) => {
    const id = String(sessionId);
    sessionStore.remove(id);
    return { sessionId: id };
  });

  handle('providers:list', () => listProviders());

  handle('audio:transcribe', async (_event, payload) => {
    const settings = settingsStore.get();
    const wav = payload?.wav;
    if (!wav) throw new Error('Нет аудиоданных.');
    // The renderer hands over base64 — structured clone cannot carry a buffer.
    const buffer = Buffer.from(String(wav), 'base64');
    if (!buffer.length) throw new Error('Пустой аудиофрагмент.');
    // The provider decides which ASR dialect to use; a provider without one
    // throws a clear ASR_UNAVAILABLE error instead of failing silently.
    const provider = createProvider(settings.api);
    return provider.transcribe({
      wav: buffer,
      filename: `${payload?.source ?? 'clip'}.wav`,
      language: settings.api.asrLanguage || '',
    });
  });

  /**
   * Keeps the recording on disk, so nothing is lost: the file is written next
   * to the profile and the transcript refers to it.
   */
  handle('audio:save', async (_event, payload) => {
    const wav = payload?.wav;
    if (!wav) throw new Error('Нет аудиоданных.');
    const buffer = Buffer.from(String(wav), 'base64');
    if (!buffer.length) throw new Error('Пустой аудиофрагмент.');

    const folder = recordingsDir();
    await fsp.mkdir(folder, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const source = String(payload?.source ?? 'clip').replace(/[^\w-]+/g, '');
    const name = `${stamp}-${source}.wav`;
    const target = path.join(folder, name);
    await fsp.writeFile(target, buffer);
    return { name, path: target, folder, bytes: buffer.length };
  });

  /**
   * Transcribes a recording that is already on disk — for the case when the
   * first attempt failed (no API key, no balance) and the user wants to try
   * again with the file that was saved.
   */
  handle('audio:transcribeFile', async (_event, target) => {
    const settings = settingsStore.get();
    const file = path.resolve(String(target ?? ''));
    if (!isInsideFolder(recordingsDir(), file)) {
      throw new Error('Это не запись приложения.');
    }
    const buffer = await fsp.readFile(file);
    const provider = createProvider(settings.api);
    return provider.transcribe({
      wav: buffer,
      filename: path.basename(file),
      language: settings.api.asrLanguage || '',
    });
  });

  handle('api:test', async () => {
    const settings = settingsStore.get();
    if (!settings.api.apiKey) throw new Error('Ключ API не задан.');
    const provider = createProvider(settings.api);
    const models = await provider.listModels();
    return { ok: true, provider: provider.id, baseUrl: provider.baseUrl, models };
  });

  handle('window:update', (_event, patch) => applyWindowPatch(patch));
  handle('window:getState', (event) => windowState(event.sender));
  handle('window:openPanel', (_event, section) => openPanel(section === 'api' ? 'api' : undefined));

  handle('app:openPath', async (_event, target) => {
    const resolved = resolveInside(settingsStore.get().agent.workingDir, target);
    const isFolder = (await fsp.stat(resolved)).isDirectory();
    if (!isFolder && !SAFE_TO_OPEN.test(resolved)) {
      shell.showItemInFolder(resolved);
      return true;
    }
    const error = await shell.openPath(resolved);
    if (error) throw new Error(error);
    return true;
  });

  handle('app:reveal', (_event, target) => {
    const file = path.resolve(String(target));
    const allowed = [recordingsDir(), settingsStore.get().agent.workingDir];
    if (!allowed.some((folder) => isInsideFolder(folder, file))) {
      throw new Error('Путь вне папок приложения.');
    }
    shell.showItemInFolder(file);
    return true;
  });

  handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    userData: app.getPath('userData'),
    workingDir: settingsStore.get().agent.workingDir,
  }));

  handle('attachment:save', async (_event, payload) => {
    const folder = settingsStore.get().agent.workingDir;
    const bytes = Buffer.from(payload?.data ?? []);
    await fsp.mkdir(folder, { recursive: true });
    const name = await writeNewFile(folder, attachmentName(payload?.name), bytes);
    return { name, path: name, size: bytes.length, bytes: bytes.length };
  });

  ipcMain.on('chat:append', (_event, text) => {
    broadcast('chat:message', { role: 'user', text: String(text ?? ''), at: Date.now() });
  });

  ipcMain.on('pet:requestPopout', () => {
    createPetWindow();
    broadcastWindowState();
  });
}

// ---------------------------------------------------------------------------
// Permissions and system audio
// ---------------------------------------------------------------------------

function configureSession() {
  const defaultSession = session.defaultSession;

  defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    if (permission === 'media' || permission === 'display-capture' || permission === 'audioCapture') {
      callback(true);
      return;
    }
    callback(false);
  });

  // Windows loopback: the renderer asks for a display stream and gets the system
  // audio of the whole desktop without a system picker.
  defaultSession.setDisplayMediaRequestHandler(
    (request, callback) => {
      void (async () => {
        try {
          const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 0, height: 0 }, // only the sound is needed
          });
          if (!sources.length) {
            callback({});
            return;
          }
          callback({ video: sources[0], audio: 'loopback' });
        } catch {
          callback({});
        }
      })();
    },
    { useSystemPicker: false },
  );
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => openPanel());

  app.whenReady().then(() => {
    settingsStore = new SettingsStore();
    sessionStore = new SessionStore(path.join(app.getPath('userData'), 'sessions'));
    setupTools();
    configureSession();
    registerIpc();
    createMainWindow();
    console.log(`[pixel-cat] запущено · ${app.getVersion()} · данные: ${app.getPath('userData')}`);
    if (startupArg === 'pet') {
      createPetWindow();
      broadcastWindowState();
    }

    // The display the cat sits on is gone (cable pulled, projector off): the
    // cat moves to the nearest remaining display, to the same relative spot —
    // not silently and not to whatever display comes first (R7).
    screen.on('display-removed', (_event, oldDisplay) => {
      if (!petWindow || petWindow.isDestroyed()) return;
      const bounds = petWindow.getBounds();
      if (displayForBounds(bounds).id !== oldDisplay.id) return;
      const displays = screen.getAllDisplays();
      const target = nearestDisplayToRect(displays, oldDisplay.workArea, oldDisplay.id);
      const oldArea = oldDisplay.workArea;
      const relativeX = (bounds.x + bounds.width / 2 - oldArea.x) / Math.max(1, oldArea.width);
      const relativeY = (bounds.y + bounds.height / 2 - oldArea.y) / Math.max(1, oldArea.height);
      const area = target.workArea;
      const place = clampIntoDisplay(
        target,
        area.x + relativeX * area.width - bounds.width / 2,
        area.y + relativeY * area.height - bounds.height / 2,
        bounds.width,
        bounds.height,
      );
      petWindow.setPosition(place.x, place.y);
      rememberPetPosition();
      console.log(`[pixel-cat] дисплей ${oldDisplay.id} отключён — кот переехал на ближайший`);
      mergeState({ message: 'Экран отключился — кот переехал на соседний' });
    });

    // Resolution and taskbar changes move the work area: the cat stays inside
    // its display.
    screen.on('display-metrics-changed', (_event, display, changedMetrics) => {
      if (!petWindow || petWindow.isDestroyed()) return;
      if (!Array.isArray(changedMetrics) || !changedMetrics.includes('workArea')) return;
      const bounds = petWindow.getBounds();
      const owner = displayForBounds(bounds);
      if (owner.id !== display.id) return;
      const fixed = clampIntoDisplay(owner, bounds.x, bounds.y, bounds.width, bounds.height);
      if (fixed.x !== bounds.x || fixed.y !== bounds.y) {
        petWindow.setPosition(fixed.x, fixed.y);
      }
      rememberPetPosition();
    });

    tray = new Tray(trayIcon());
    tray.setToolTip('Пиксельный кот — ИИ-агент');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: 'Панель агента',
          click: () => openPanel(),
        },
        {
          label: 'Кот на рабочем столе',
          click: () => {
            createPetWindow();
            broadcastWindowState();
          },
        },
        { type: 'separator' },
        {
          label: 'Выход',
          click: () => {
            quitting = true;
            app.quit();
          },
        },
      ]),
    );
    // A click on the tray always brings the panel back — even after it was closed.
    tray.on('click', () => openPanel());

    app.on('activate', () => openPanel());
  });

  // The cat is a tray application: closing every window does not end it.
  app.on('window-all-closed', () => {});

  app.on('before-quit', () => {
    quitting = true;
    for (const controller of agentRuns.values()) controller.abort();
  });
}

module.exports = { applyWindowPatch };
