'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const agentCallbacks = new Map();

ipcRenderer.on('agent:event', (_event, payload) => {
  const callback = agentCallbacks.get(String(payload?.requestId));
  if (!callback) return;
  try {
    callback(payload?.event ?? {});
  } catch {
    // a broken listener must not break the stream
  }
});

function subscribe(channel, callback) {
  const listener = (_event, payload) => {
    try {
      callback(payload);
    } catch {
      // ignore listener errors
    }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('cat', {
  version: '1.0.0',

  state: {
    get: () => ipcRenderer.invoke('state:get'),
    set: (patch) => ipcRenderer.invoke('state:set', patch),
    onChange: (callback) => subscribe('state:changed', callback),
  },

  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (patch) => ipcRenderer.invoke('settings:set', patch),
    setApiKey: (apiKey) => ipcRenderer.invoke('settings:apiKey', apiKey),
    pickFolder: () => ipcRenderer.invoke('settings:pickFolder'),
    onChange: (callback) => subscribe('settings:changed', callback),
  },

  // The provider presets (MiniMax, OpenAI, NVIDIA NIM, custom endpoint) come
  // from the registry in the main process — the renderer never hardcodes them.
  providers: {
    list: () => ipcRenderer.invoke('providers:list'),
  },

  assets: {
    list: () => ipcRenderer.invoke('assets:list'),
  },

  agent: {
    async run(payload, onEvent) {
      const requestId = String(payload?.requestId || `req-${Date.now()}`);
      if (typeof onEvent === 'function') agentCallbacks.set(requestId, onEvent);
      try {
        return await ipcRenderer.invoke('agent:run', { ...(payload ?? {}), requestId });
      } finally {
        agentCallbacks.delete(requestId);
      }
    },
    stop: (requestId) => ipcRenderer.invoke('agent:stop', requestId),
    newSession: () => ipcRenderer.invoke('agent:newSession'),
    sessions: () => ipcRenderer.invoke('agent:sessions'),
    history: (sessionId) => ipcRenderer.invoke('agent:history', sessionId),
    reset: (sessionId) => ipcRenderer.invoke('agent:reset', sessionId),
    onEvent: (callback) => subscribe('agent:event', (payload) => callback(payload?.event ?? {})),
  },

  audio: {
    transcribe: (payload) => ipcRenderer.invoke('audio:transcribe', payload),
    transcribeFile: (target) => ipcRenderer.invoke('audio:transcribeFile', target),
    save: (payload) => ipcRenderer.invoke('audio:save', payload),
  },

  window: {
    update: (patch) => ipcRenderer.invoke('window:update', patch),
    getState: () => ipcRenderer.invoke('window:getState'),
    openPanel: (section) => ipcRenderer.invoke('window:openPanel', section),
    onOpenSection: (callback) => subscribe('panel:open', callback),
    onChange: (callback) => subscribe('window:state', callback),
  },

  app: {
    openPath: (target) => ipcRenderer.invoke('app:openPath', target),
    reveal: (target) => ipcRenderer.invoke('app:reveal', target),
    info: () => ipcRenderer.invoke('app:info'),
  },

  api: {
    test: () => ipcRenderer.invoke('api:test'),
  },

  attachments: {
    save: (payload) => ipcRenderer.invoke('attachment:save', payload),
  },

  chat: {
    append: (text) => ipcRenderer.send('chat:append', text),
    onMessage: (callback) => subscribe('chat:message', callback),
  },

  pet: {
    requestPopout: () => ipcRenderer.send('pet:requestPopout'),
  },
});
