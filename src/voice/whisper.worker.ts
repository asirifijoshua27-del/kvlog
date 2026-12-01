/// <reference lib="webworker" />
// Offline speech recognition (Whisper) in a background thread, so the UI never stutters.
// Models come from the kvlog-model: scheme (downloaded once in Settings). Nothing is fetched
// from the internet here: the WebAssembly engine is bundled with KVLOG.
import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import ortWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import ortMjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';

export type WhisperRequest =
  | { type: 'load'; model: string }
  | { type: 'transcribe'; id: number; audio: Float32Array };

export type WhisperResponse =
  | { type: 'loading' }
  | { type: 'ready'; threads: number }
  | { type: 'result'; id: number; text: string; ms: number }
  | { type: 'error'; id?: number; message: string };

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = 'kvlog-model://models/';
env.useBrowserCache = false;
env.useWasmCache = false;
const onnx = env.backends.onnx as { wasm?: { wasmPaths?: unknown; numThreads?: number } };
const threads = typeof SharedArrayBuffer !== 'undefined' ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
if (onnx.wasm) {
  onnx.wasm.wasmPaths = { mjs: new URL(ortMjsUrl, self.location.href).href, wasm: new URL(ortWasmUrl, self.location.href).href };
  onnx.wasm.numThreads = threads;
}

let recogniser: Promise<AutomaticSpeechRecognitionPipeline> | null = null;
const post = (message: WhisperResponse) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(message);

self.onmessage = async (event: MessageEvent<WhisperRequest>) => {
  const msg = event.data;
  if (msg.type === 'load') {
    post({ type: 'loading' });
    recogniser = pipeline('automatic-speech-recognition', msg.model, { device: 'wasm', dtype: 'q8' }) as Promise<AutomaticSpeechRecognitionPipeline>;
    try {
      const asr = await recogniser;
      // A short silent run, so the first real phrase is not slowed down by start-up work.
      await asr(new Float32Array(16000));
      post({ type: 'ready', threads });
    } catch (error) {
      recogniser = null;
      post({ type: 'error', message: `The speech model could not start: ${(error as Error).message}` });
    }
    return;
  }
  if (msg.type === 'transcribe') {
    if (!recogniser) {
      post({ type: 'error', id: msg.id, message: 'The speech model is not loaded.' });
      return;
    }
    const started = performance.now();
    try {
      const asr = await recogniser;
      const output = await asr(msg.audio);
      const text = (Array.isArray(output) ? output.map((o) => o.text).join(' ') : output.text).trim();
      post({ type: 'result', id: msg.id, text, ms: Math.round(performance.now() - started) });
    } catch (error) {
      post({ type: 'error', id: msg.id, message: (error as Error).message });
    }
  }
};
