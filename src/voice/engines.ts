// Speech engines for voice detection. Both report the same way: the words of the phrase being
// spoken so far (final = false, updated as it goes) and then the phrase once it ends (final = true).
//   offline: Whisper in a background thread, on this PC. Phrases are cut at pauses.
//   online:  Deepgram's streaming service. Needs internet and an API key.
import workletUrl from './pcm.worklet.ts?worker&url';
import type { WhisperRequest, WhisperResponse } from './whisper.worker';

export const SAMPLE_RATE = 16000;

/** Set localStorage 'kvlog.voice.debug' to '1' to log what the engines hear (for troubleshooting). */
const debug = (...args: unknown[]) => {
  try {
    if (localStorage.getItem('kvlog.voice.debug') === '1') console.debug('[voice]', ...args);
  } catch {
    // No storage: no logging.
  }
};

export type EngineStatus =
  | { state: 'starting' }
  | { state: 'loading'; detail: string }
  | { state: 'listening'; detail: string }
  | { state: 'reconnecting'; detail: string }
  | { state: 'error'; message: string };

export interface EngineCallbacks {
  onText: (text: string, final: boolean) => void;
  /** Loudness of the microphone, 0 to 1, about ten times a second. */
  onLevel: (level: number) => void;
  onStatus: (status: EngineStatus) => void;
}

export interface RunningEngine {
  stop: () => void;
}

// ----- Microphone -----

interface Microphone {
  stop: () => void;
}

async function openMicrophone(deviceId: string, onFrame: (samples: Float32Array) => void): Promise<Microphone> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This PC does not allow KVLOG to use a microphone.');
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
  } catch (error) {
    const name = (error as Error).name;
    if (name === 'NotFoundError' || name === 'OverconstrainedError') throw new Error('The chosen microphone was not found. Pick another in Settings → Voice detection.');
    if (name === 'NotAllowedError') throw new Error('Windows did not allow KVLOG to use the microphone. Check Settings → Privacy → Microphone in Windows.');
    throw new Error(`Could not open the microphone: ${(error as Error).message}`);
  }
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    await context.audioWorklet.addModule(workletUrl);
  } catch (error) {
    stream.getTracks().forEach((t) => t.stop());
    void context.close();
    throw new Error(`Could not start audio processing: ${(error as Error).message}`);
  }
  const source = context.createMediaStreamSource(stream);
  const tap = new AudioWorkletNode(context, 'kvlog-pcm-tap');
  const mute = context.createGain();
  mute.gain.value = 0;
  tap.port.onmessage = (event: MessageEvent<Float32Array>) => onFrame(event.data);
  source.connect(tap);
  tap.connect(mute);
  mute.connect(context.destination);
  return {
    stop: () => {
      tap.port.onmessage = null;
      source.disconnect();
      tap.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      void context.close();
    }
  };
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

const levelOf = (value: number) => Math.min(1, Math.sqrt(value) * 2.2);

// ----- Offline: Whisper -----

const PRE_ROLL_FRAMES = 3; // 0.3 s kept from before speech starts
const END_SILENCE_FRAMES = 7; // a 0.7 s pause ends a phrase
const MAX_PHRASE_FRAMES = 80; // 8 s at most, so long readings are not held back
const PARTIAL_EVERY_FRAMES = 12; // ask for the words so far every 1.2 s

export async function startOfflineEngine(model: string, deviceId: string, cb: EngineCallbacks): Promise<RunningEngine> {
  cb.onStatus({ state: 'starting' });
  const worker = new Worker(new URL('./whisper.worker.ts', import.meta.url), { type: 'module' });
  const send = (msg: WhisperRequest, transfer: Transferable[] = []) => worker.postMessage(msg, transfer);
  let stopped = false;
  let busy = false;
  let nextId = 1;
  const pendingFinals: Float32Array[] = [];
  const finals = new Set<number>();
  let lastMs = 0;
  let threads = 1;

  const ready = new Promise<void>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<WhisperResponse>) => {
      const msg = event.data;
      if (msg.type === 'loading') cb.onStatus({ state: 'loading', detail: 'Loading the speech model…' });
      else if (msg.type === 'ready') {
        threads = msg.threads;
        resolve();
      } else if (msg.type === 'error' && msg.id === undefined) reject(new Error(msg.message));
      else if (msg.type === 'result' || msg.type === 'error') {
        busy = false;
        const final = msg.id !== undefined && finals.delete(msg.id);
        debug(msg.type, final ? 'final' : 'partial', msg.type === 'result' ? JSON.stringify(msg.text) + ' ' + msg.ms + ' ms' : msg.message);
        if (msg.type === 'result') {
          lastMs = msg.ms;
          if (!stopped) {
            cb.onText(cleanWhisper(msg.text), final);
            cb.onStatus({ state: 'listening', detail: `Offline · ${(lastMs / 1000).toFixed(1)} s per phrase · ${threads} core${threads === 1 ? '' : 's'}` });
          }
        }
        const queued = pendingFinals.shift();
        if (queued && !stopped) transcribe(queued, true);
      }
    };
    worker.onerror = (event) => reject(new Error(event.message || 'The speech thread stopped.'));
  });

  function transcribe(audio: Float32Array, final: boolean): void {
    if (busy) {
      // A finished phrase always gets heard; a "words so far" request is skipped when busy.
      if (final) pendingFinals.push(audio);
      return;
    }
    busy = true;
    const id = nextId++;
    if (final) finals.add(id);
    debug('transcribe', final ? 'final' : 'partial', (audio.length / SAMPLE_RATE).toFixed(1) + ' s');
    send({ type: 'transcribe', id, audio }, [audio.buffer]);
  }

  send({ type: 'load', model });
  try {
    await ready;
  } catch (error) {
    worker.terminate();
    throw error;
  }

  // Phrase detection: speech is anything clearly louder than the room's background noise.
  let noise = 0.004;
  const preRoll: Float32Array[] = [];
  let phrase: Float32Array[] = [];
  let silent = 0;
  let sinceLastPartial = 0;
  let frames = 0;

  const join = (frames: Float32Array[]) => {
    const out = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
    let o = 0;
    for (const f of frames) {
      out.set(f, o);
      o += f.length;
    }
    return out;
  };

  const finishPhrase = () => {
    if (phrase.length > PRE_ROLL_FRAMES + 2) transcribe(join(phrase), true);
    phrase = [];
    silent = 0;
    sinceLastPartial = 0;
  };

  let mic: Microphone;
  try {
    mic = await openMicrophone(deviceId, (frame) => {
      if (stopped) return;
      const level = rms(frame);
      cb.onLevel(levelOf(level));
      if ((frames++ % 20) === 0) debug('level', level.toFixed(3), 'noise', noise.toFixed(4), 'phrase frames', phrase.length);
      const speaking = level > Math.max(0.012, noise * 3);
      // The background level follows quiet moments quickly and loud ones slowly.
      noise = speaking ? noise * 1.002 : noise * 0.9 + level * 0.1;
      if (phrase.length === 0) {
        preRoll.push(frame);
        if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift();
        if (speaking) {
          phrase = [...preRoll];
          preRoll.length = 0;
        }
        return;
      }
      phrase.push(frame);
      silent = speaking ? 0 : silent + 1;
      sinceLastPartial += 1;
      if (silent >= END_SILENCE_FRAMES || phrase.length >= MAX_PHRASE_FRAMES) finishPhrase();
      else if (sinceLastPartial >= PARTIAL_EVERY_FRAMES && !busy) {
        sinceLastPartial = 0;
        transcribe(join(phrase), false);
      }
    });
  } catch (error) {
    worker.terminate();
    throw error;
  }
  cb.onStatus({ state: 'listening', detail: `Offline · ${threads} core${threads === 1 ? '' : 's'}` });

  return {
    stop: () => {
      stopped = true;
      mic.stop();
      worker.terminate();
    }
  };
}

/** Whisper writes "[BLANK_AUDIO]", "(music)" and the like for sounds that are not words. */
function cleanWhisper(text: string): string {
  return text.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ').replace(/\s+/g, ' ').trim();
}

// ----- Online: Deepgram -----

const DEEPGRAM_URL =
  'wss://api.deepgram.com/v1/listen?model=nova-3&language=en&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&numerals=true&endpointing=400&punctuate=false';

interface DeepgramMessage {
  type?: string;
  is_final?: boolean;
  channel?: { alternatives?: { transcript?: string }[] };
}

export async function startOnlineEngine(apiKey: string, deviceId: string, cb: EngineCallbacks): Promise<RunningEngine> {
  cb.onStatus({ state: 'starting' });
  let stopped = false;
  let socket: WebSocket | null = null;
  let retryTimer: number | null = null;
  let attempts = 0;
  let keepAlive: number | null = null;

  const connect = () =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(DEEPGRAM_URL, ['token', apiKey]);
      ws.binaryType = 'arraybuffer';
      let opened = false;
      ws.onopen = () => {
        opened = true;
        attempts = 0;
        socket = ws;
        cb.onStatus({ state: 'listening', detail: 'Online · Deepgram' });
        resolve();
      };
      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;
        try {
          const msg = JSON.parse(event.data) as DeepgramMessage;
          if (msg.type !== 'Results') return;
          const text = msg.channel?.alternatives?.[0]?.transcript ?? '';
          if (text || msg.is_final) cb.onText(text, msg.is_final === true);
        } catch {
          // Ignore anything that is not a transcript.
        }
      };
      ws.onclose = (event) => {
        if (socket === ws) socket = null;
        if (!opened) {
          reject(new Error(event.code === 1008 || event.code === 4001 || event.code === 1006 ? 'Deepgram refused the connection. Check the API key and the internet connection.' : `Deepgram closed the connection (${event.code}).`));
          return;
        }
        if (stopped) return;
        // Dropped during the service: keep trying, a little slower each time.
        attempts += 1;
        const wait = Math.min(15000, 1000 * attempts);
        cb.onStatus({ state: 'reconnecting', detail: `Connection lost. Trying again in ${Math.round(wait / 1000)} s…` });
        retryTimer = window.setTimeout(() => {
          connect().catch((error: Error) => cb.onStatus({ state: 'reconnecting', detail: error.message }));
        }, wait);
      };
    });

  await connect();

  // Deepgram closes a connection that receives nothing for 10 s.
  keepAlive = window.setInterval(() => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'KeepAlive' }));
  }, 5000);

  let mic: Microphone;
  try {
    mic = await openMicrophone(deviceId, (frame) => {
      if (stopped) return;
      cb.onLevel(levelOf(rms(frame)));
      if (socket?.readyState !== WebSocket.OPEN) return;
      const pcm = new Int16Array(frame.length);
      for (let i = 0; i < frame.length; i++) pcm[i] = Math.max(-1, Math.min(1, frame[i])) * 0x7fff;
      socket.send(pcm.buffer);
    });
  } catch (error) {
    stopped = true;
    if (keepAlive !== null) window.clearInterval(keepAlive);
    (socket as WebSocket | null)?.close();
    throw error;
  }

  return {
    stop: () => {
      stopped = true;
      mic.stop();
      if (keepAlive !== null) window.clearInterval(keepAlive);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'CloseStream' }));
      socket?.close();
    }
  };
}

export async function listMicrophones(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
}
