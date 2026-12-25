/**
 * AudioWorklet that forwards raw mono PCM frames to the main thread.
 * Runs on the audio render thread, so it never blocks on the UI.
 */
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Float32Array(4096);
    this._offset = 0;
    this._running = true;
    this.port.onmessage = () => {
      this._running = false;
    };
  }

  process(inputs) {
    // Returning false lets the browser free the finished processor.
    if (!this._running) return false;
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      let read = 0;
      while (read < channel.length) {
        const space = this._buffer.length - this._offset;
        const take = Math.min(space, channel.length - read);
        this._buffer.set(channel.subarray(read, read + take), this._offset);
        this._offset += take;
        read += take;
        if (this._offset === this._buffer.length) {
          this.port.postMessage(this._buffer.slice(0));
          this._offset = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
