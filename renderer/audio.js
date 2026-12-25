/**
 * Audio capture for the mascot.
 *
 * One recording session produces ONE file: the microphone and the system mix
 * are summed in the audio graph, so a single WAV holds both. Earlier versions
 * cut a new file every few seconds, which filled the disk with fragments of
 * one recording.
 *
 *   mic    — the microphone of the machine;
 *   system — everything the desktop is playing (Windows WASAPI loopback).
 *
 * Each source has its own gain, so it can be switched off while the recording
 * goes on. The dictation in the composer is a separate, shorter capture: it
 * records the microphone alone and hands the text to the input field.
 */
(function () {
  const TARGET_RATE = 16000;

  function writeAscii(view, offset, text) {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  }

  /** Wraps 16-bit mono samples into a WAV file. */
  function wavFile(samples, sampleRate) {
    const bytesPerSample = 2;
    const dataBytes = samples.length * bytesPerSample;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    writeAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeAscii(view, 8, 'WAVE');
    writeAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * bytesPerSample, true);
    view.setUint16(32, bytesPerSample, true);
    view.setUint16(34, 16, true);
    writeAscii(view, 36, 'data');
    view.setUint32(40, dataBytes, true);
    // WAV is little-endian, and so is every machine Electron runs on.
    new Int16Array(buffer, 44).set(samples);
    return buffer;
  }

  function encodeWav(samples, sampleRate) {
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      const value = Math.max(-1, Math.min(1, samples[i]));
      pcm[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
    }
    return wavFile(pcm, sampleRate);
  }

  function resample(input, fromRate, toRate) {
    if (fromRate === toRate) return input;
    const ratio = fromRate / toRate;
    const length = Math.max(1, Math.floor(input.length / ratio));
    const output = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      const position = i * ratio;
      const index = Math.floor(position);
      const fraction = position - index;
      const a = input[index] ?? 0;
      const b = input[index + 1] ?? a;
      output[i] = a + (b - a) * fraction;
    }
    return output;
  }

  /**
   * Collects a recording in the format of the file: 16 kHz, 16 bit. The raw
   * stream of the sound card takes six times more memory, and converting an
   * hour of it at once would freeze the window on «Стоп».
   */
  class PcmCollector {
    constructor(fromRate, toRate = TARGET_RATE) {
      this.ratio = fromRate / toRate;
      this.position = 0; // where the next output sample is, relative to the next chunk
      this.last = 0; // the last sample of the previous chunk, index -1 of the next one
      this.parts = [];
      this.length = 0;
    }

    push(chunk) {
      if (!chunk?.length) return;
      const out = new Int16Array(Math.ceil((chunk.length + 1) / this.ratio) + 1);
      let count = 0;
      while (this.position < chunk.length - 1) {
        const index = Math.floor(this.position);
        const fraction = this.position - index;
        const a = index < 0 ? this.last : chunk[index];
        const b = chunk[index + 1];
        const value = Math.max(-1, Math.min(1, a + (b - a) * fraction));
        out[count] = value < 0 ? value * 0x8000 : value * 0x7fff;
        count += 1;
        this.position += this.ratio;
      }
      this.position -= chunk.length;
      this.last = chunk[chunk.length - 1];
      this.parts.push(out.slice(0, count));
      this.length += count;
    }

    /** The WAV file and its duration; null when nothing was recorded. */
    toWav() {
      if (!this.length) return null;
      const merged = new Int16Array(this.length);
      let offset = 0;
      for (const part of this.parts) {
        merged.set(part, offset);
        offset += part.length;
      }
      return { wav: wavFile(merged, TARGET_RATE), durationMs: (this.length / TARGET_RATE) * 1000 };
    }
  }

  function rms(samples) {
    if (!samples.length) return 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
    return Math.sqrt(sum / samples.length);
  }

  async function openStream(source) {
    if (source === 'mic') {
      return navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    }
    if (source === 'system') {
      // The main process intercepts this call and hands back the desktop screen
      // plus the system audio track (Windows loopback).
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const audioTrack = stream.getAudioTracks()[0];
      if (!audioTrack) {
        stream.getTracks().forEach((track) => track.stop());
        throw new Error('Системный звук недоступен: у экрана нет аудиодорожки.');
      }
      stream.getVideoTracks().forEach((track) => track.stop());
      return stream;
    }
    throw new Error(`Неизвестный источник: ${source}`);
  }

  /** The microphone or the mix goes through this chain into a PcmCollector. */
  function openCapture(ctx) {
    const input = ctx.createGain();
    const worklet = new AudioWorkletNode(ctx, 'pcm-capture');
    const sink = ctx.createGain();
    sink.gain.value = 0;
    input.connect(worklet);
    worklet.connect(sink);
    sink.connect(ctx.destination);
    const collector = new PcmCollector(ctx.sampleRate);
    worklet.port.onmessage = (event) => collector.push(event.data);
    return {
      input,
      collector,
      close() {
        worklet.port.onmessage = null;
        // Without this message the processor stays alive on the audio thread.
        worklet.port.postMessage('stop');
        for (const node of [input, worklet, sink]) node.disconnect();
      },
    };
  }

  function stopStream(stream) {
    stream?.getTracks().forEach((track) => track.stop());
  }

  class AudioManager {
    constructor(options = {}) {
      this.options = options;
      this.context = null;
      this.contextReady = null;
      this.capture = null;
      this.sources = new Map();
      this.recording = false;
      this.dictating = false;
      this.meterTimer = null;
    }

    get isRecording() {
      return this.recording;
    }

    async _ensureContext() {
      if (!this.contextReady) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) throw new Error('В этом окружении нет Web Audio.');
        this.context = new Ctx();
        this.contextReady = this.context.audioWorklet.addModule('pcm-worklet.js');
      }
      try {
        await this.contextReady;
      } catch (error) {
        // The next attempt starts from scratch instead of a half-ready context.
        void this.context.close().catch(() => {});
        this.context = null;
        this.contextReady = null;
        throw error;
      }
      if (this.context.state === 'suspended') await this.context.resume();
      return this.context;
    }

    /** Nobody records: the audio thread has nothing to do. */
    _rest() {
      if (this.recording || this.dictating) return;
      if (this.context?.state === 'running') void this.context.suspend().catch(() => {});
    }

    async _attach(source) {
      let stream;
      try {
        stream = await openStream(source);
      } catch (error) {
        this.options.onError?.(source, String(error?.message ?? error));
        return null;
      }
      // «Стоп» was pressed while the permission was being asked for.
      if (!this.recording || !this.capture) {
        stopStream(stream);
        return null;
      }
      const ctx = this.context;
      const node = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      gain.gain.value = 1;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      node.connect(gain);
      gain.connect(analyser);
      gain.connect(this.capture.input);
      // The device was unplugged: say so, the other source goes on.
      stream.getAudioTracks()[0]?.addEventListener('ended', () => {
        this.options.onError?.(source, 'источник отключился, запись продолжается без него.');
      });
      this.sources.set(source, {
        stream, node, gain, analyser, enabled: true, levels: new Float32Array(analyser.fftSize),
      });
      this.options.onState?.(source, true);
      return source;
    }

    _readLevels() {
      for (const [source, entry] of this.sources) {
        entry.analyser.getFloatTimeDomainData(entry.levels);
        this.options.onLevel?.(source, entry.enabled ? rms(entry.levels) : 0);
      }
    }

    /**
     * Starts one session: the microphone and the system mix are summed in one
     * file. Resolves with false when no source could be opened.
     */
    async startRecording(enabled = ['mic', 'system']) {
      if (this.recording) return true;
      this.recording = true;
      try {
        this.capture = openCapture(await this._ensureContext());
        for (const source of enabled) await this._attach(source);
      } catch (error) {
        this._teardown();
        this.options.onError?.('mix', String(error?.message ?? error));
        return false;
      }
      if (!this.recording) return false;
      if (!this.sources.size) {
        this._teardown();
        return false;
      }
      this.meterTimer = setInterval(() => this._readLevels(), 90);
      this.options.onRecording?.(true, [...this.sources.keys()]);
      return true;
    }

    /** Switches one source off or on while the recording goes on. */
    setSourceEnabled(source, enabled) {
      const entry = this.sources.get(source);
      if (!entry || !this.context) return false;
      entry.enabled = Boolean(enabled);
      entry.gain.gain.setTargetAtTime(entry.enabled ? 1 : 0, this.context.currentTime, 0.01);
      return entry.enabled;
    }

    isSourceEnabled(source) {
      return Boolean(this.sources.get(source)?.enabled);
    }

    /** Stops the session and hands over one mixed file. */
    async stopRecording() {
      if (!this.recording) return null;
      const result = this.capture?.collector.toWav() ?? null;
      this._teardown();
      this.options.onRecording?.(false, []);
      if (!result) return null;
      this.options.onSession?.('mix', result.wav, result.durationMs);
      return result;
    }

    _teardown() {
      this.recording = false;
      clearInterval(this.meterTimer);
      this.meterTimer = null;
      for (const entry of this.sources.values()) {
        entry.node.disconnect();
        stopStream(entry.stream);
      }
      this.sources.clear();
      this.capture?.close();
      this.capture = null;
      this._rest();
    }

    /**
     * Dictation for the composer: the microphone alone. Resolves with the
     * recorded WAV; the caller decides how to recognise it.
     */
    async dictate({ maxMs = 20000 } = {}) {
      if (this.dictating) return null;
      this.dictating = true;
      let capture = null;
      let stream = null;
      let source = null;
      try {
        const ctx = await this._ensureContext();
        try {
          stream = await openStream('mic');
        } catch (error) {
          this.options.onError?.('mic', String(error?.message ?? error));
          return null;
        }
        capture = openCapture(ctx);
        source = ctx.createMediaStreamSource(stream);
        source.connect(capture.input);

        await new Promise((resolve) => setTimeout(resolve, 1200));
        const started = Date.now();
        while (Date.now() - started < maxMs && this.dictating) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        return capture.collector.toWav();
      } finally {
        this.dictating = false;
        source?.disconnect();
        capture?.close();
        stopStream(stream);
        this._rest();
      }
    }

    /** Ends the dictation early. */
    stopDictating() {
      this.dictating = false;
    }
  }

  window.CatAudio = { AudioManager, PcmCollector, encodeWav, resample, TARGET_RATE };
})();
