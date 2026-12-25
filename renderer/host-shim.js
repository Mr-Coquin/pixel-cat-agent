/**
 * Host shim.
 *
 * The mascot UI was written for the Mini App host and talks to it through
 * `window.mcode.miniapp`. In the standalone Electron build the same contract is
 * served from the local main process instead, so the mascot code stays intact.
 */
(function () {
  const cat = window.cat;
  if (!cat) {
    console.error('[pixel-cat] Electron bridge is missing — the UI cannot reach the app.');
    return;
  }

  const nativeFetch = window.fetch.bind(window);

  function base64ToBytes(base64) {
    const binary = atob(String(base64 ?? ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function jsonResponse(payload) {
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  // The mascot posts its state to `api/state` and uploads attachments to
  // `api/upload`. Both now go straight to the main process.
  window.fetch = async function fetchShim(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.startsWith('api/')) {
      if (url.startsWith('api/state')) {
        let patch = {};
        try {
          patch = init && init.body ? JSON.parse(init.body) : {};
        } catch {
          patch = {};
        }
        const state = await cat.state.set(patch);
        return jsonResponse(state);
      }
      if (url.startsWith('api/upload')) {
        let payload = {};
        try {
          payload = init && init.body ? JSON.parse(init.body) : {};
        } catch {
          payload = {};
        }
        const saved = await cat.attachments.save({
          name: payload.name,
          data: base64ToBytes(payload.data),
        });
        return jsonResponse(saved);
      }
      return jsonResponse({});
    }
    return nativeFetch(input, init);
  };

  const miniappWindow = {
    update: (patch) => cat.window.update(patch),
    getState: () => cat.window.getState(),
    onDidChangeState: (callback) => cat.window.onChange(callback),
  };

  const miniappAgent = {
    run: (payload, handlers) => cat.agent.run(payload ?? {}, handlers && handlers.onEvent),
    create: async () => cat.agent.newSession(),
    open: async (sessionId) => {
      window.dispatchEvent(new CustomEvent('cat:open-session', { detail: { sessionId } }));
      return true;
    },
  };

  const miniappMessage = {
    append: async (text) => {
      cat.chat.append(text);
    },
  };

  window.mcode = {
    miniapp: {
      window: miniappWindow,
      agent: miniappAgent,
      message: miniappMessage,
    },
  };
})();
