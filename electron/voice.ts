// Voice detection, main-process side: downloading the offline speech models and serving them
// to the UI through the kvlog-model: scheme. Downloads come only from the fixed addresses below
// (pinned versions on Hugging Face); the scheme serves only the files listed here.
import { app, net, protocol } from 'electron';
import { createReadStream, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { VOICE_MODELS, type VoiceModelId, type VoiceModelStatus, type VoiceSystemState } from '../shared/voice-match';
import { canEncrypt, hasVoiceKey } from './settings';

export const MODEL_SCHEME = 'kvlog-model';

/** Pinned versions, so every church gets exactly the files KVLOG was tested with. */
const REPOS: Record<VoiceModelId, { repo: string; revision: string }> = {
  'base.en': { repo: 'onnx-community/whisper-base.en', revision: '51eefc0af78b103839eda9e7e4f4186acc6517fe' },
  'tiny.en': { repo: 'onnx-community/whisper-tiny.en', revision: '794207fec2761281fe63a23a94b7e9f53a4efbc1' }
};

/** The files the speech recogniser loads. Anything else is refused. */
export const MODEL_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model_quantized.onnx',
  'onnx/decoder_model_merged_quantized.onnx'
] as const;

const DONE_MARKER = '.complete';
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_FILE_BYTES = 200 * 1024 * 1024;

const status: Record<VoiceModelId, VoiceModelStatus> = { 'base.en': { state: 'missing' }, 'tiny.en': { state: 'missing' } };
let notify: (state: VoiceSystemState) => void = () => undefined;

function modelsDir(): string {
  return path.join(app.getPath('userData'), 'models');
}

/** Folder name, which is also the model id the UI asks for (e.g. "whisper-base.en"). */
export function modelFolder(id: VoiceModelId): string {
  return `whisper-${id}`;
}

function isModelId(value: unknown): value is VoiceModelId {
  return typeof value === 'string' && VOICE_MODELS.some((m) => m.id === value);
}

export function getVoiceState(): VoiceSystemState {
  return { models: { ...status }, hasOnlineKey: hasVoiceKey(), canEncrypt: canEncrypt() };
}

function changed(): void {
  notify(getVoiceState());
}

/** Checks which models are already on this PC. Call once at start-up. */
export async function initVoice(onChange: (state: VoiceSystemState) => void): Promise<void> {
  notify = onChange;
  for (const m of VOICE_MODELS) {
    try {
      await fs.access(path.join(modelsDir(), modelFolder(m.id), DONE_MARKER));
      status[m.id] = { state: 'ready' };
    } catch {
      status[m.id] = { state: 'missing' };
    }
  }
  changed();
}

export function voiceStateChanged(): void {
  changed();
}

async function downloadFile(url: string, target: string, onBytes: (n: number) => void): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await net.fetch(url, { signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`The download server answered ${response.status}.`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const handle = await fs.open(`${target}.part`, 'w');
    let total = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_FILE_BYTES) throw new Error('The download is larger than expected.');
        await handle.write(value);
        onBytes(value.byteLength);
      }
    } finally {
      await handle.close();
    }
    await fs.rename(`${target}.part`, target);
  } finally {
    clearTimeout(timer);
  }
}

/** Downloads a speech model. Progress is reported through the state callback. */
export async function downloadModel(id: unknown): Promise<void> {
  if (!isModelId(id)) throw new Error('Unknown speech model.');
  if (status[id].state === 'downloading') return;
  const { repo, revision } = REPOS[id];
  const folder = path.join(modelsDir(), modelFolder(id));
  // Rough total, only for the progress bar.
  const expected = id === 'base.en' ? 77_500_000 : 41_300_000;
  let received = 0;
  let lastPercent = -1;
  status[id] = { state: 'downloading', percent: 0 };
  changed();
  try {
    await fs.rm(folder, { recursive: true, force: true });
    for (const file of MODEL_FILES) {
      const url = `https://huggingface.co/${repo}/resolve/${revision}/${file}`;
      await downloadFile(url, path.join(folder, ...file.split('/')), (n) => {
        received += n;
        const percent = Math.min(99, Math.floor((received / expected) * 100));
        if (percent !== lastPercent) {
          lastPercent = percent;
          status[id] = { state: 'downloading', percent };
          changed();
        }
      });
    }
    await fs.writeFile(path.join(folder, DONE_MARKER), new Date().toISOString(), 'utf8');
    status[id] = { state: 'ready' };
  } catch (error) {
    await fs.rm(folder, { recursive: true, force: true }).catch(() => undefined);
    const message = (error as Error).name === 'AbortError' ? 'The download took too long. Check the internet connection and try again.' : `Could not download the speech model: ${(error as Error).message}`;
    status[id] = { state: 'error', message };
  }
  changed();
}

export async function deleteModel(id: unknown): Promise<void> {
  if (!isModelId(id)) throw new Error('Unknown speech model.');
  if (status[id].state === 'downloading') throw new Error('Wait for the download to finish first.');
  await fs.rm(path.join(modelsDir(), modelFolder(id)), { recursive: true, force: true });
  status[id] = { state: 'missing' };
  changed();
}

// ----- Serving model files to the UI -----

/** Registered together with the media scheme: Electron allows only one registration call. */
export const MODEL_SCHEME_DEFINITION: Electron.CustomScheme = {
  scheme: MODEL_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
};

const CONTENT_TYPES: Record<string, string> = { json: 'application/json', onnx: 'application/octet-stream' };

/** kvlog-model://models/whisper-base.en/onnx/encoder_model_quantized.onnx */
export function handleModelProtocol(): void {
  protocol.handle(MODEL_SCHEME, async (request) => {
    const notFound = () => new Response('Not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
    try {
      const url = new URL(request.url);
      if (url.hostname !== 'models') return notFound();
      const parts = decodeURIComponent(url.pathname).replace(/^\/+/, '').split('/');
      const id = VOICE_MODELS.find((m) => modelFolder(m.id) === parts[0])?.id;
      const file = parts.slice(1).join('/');
      if (!id || !(MODEL_FILES as readonly string[]).includes(file) || status[id].state !== 'ready') return notFound();
      const full = path.join(modelsDir(), modelFolder(id), ...file.split('/'));
      const { size } = await fs.stat(full);
      return new Response(Readable.toWeb(createReadStream(full)) as unknown as ReadableStream, {
        headers: {
          'Content-Type': CONTENT_TYPES[path.extname(full).slice(1)] ?? 'application/octet-stream',
          'Content-Length': String(size),
          'Access-Control-Allow-Origin': '*'
        }
      });
    } catch {
      return notFound();
    }
  });
}
