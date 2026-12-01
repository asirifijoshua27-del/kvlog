// Audio thread: passes microphone samples (already 16 kHz mono) to the page in small batches.
// Loaded with audioWorklet.addModule(), so it has no imports.

declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

/** Samples per batch: a tenth of a second. */
const BATCH = Math.round(sampleRate / 10);

class PcmTap extends AudioWorkletProcessor {
  private buffer = new Float32Array(BATCH);
  private filled = 0;

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.filled++] = channel[i];
      if (this.filled === BATCH) {
        // The batch is handed over (transferred), which empties this.buffer: start a new one.
        this.port.postMessage(this.buffer, [this.buffer.buffer]);
        this.buffer = new Float32Array(BATCH);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('kvlog-pcm-tap', PcmTap);
