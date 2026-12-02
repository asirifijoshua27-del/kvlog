import { test, expect, _electron as electron } from '@playwright/test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// The speech model download on a flaky connection: a failed lookup of the download server (the
// error churches saw as net::ERR_NAME_NOT_RESOLVED) must give a clear message, and a second click
// on Download must continue with the files already downloaded.
// Opt-in, because it downloads the speech model: set KVLOG_VOICE_E2E=1.
test.skip(process.env.KVLOG_VOICE_E2E !== '1', 'Set KVLOG_VOICE_E2E=1 to run the model download test.');
test.setTimeout(10 * 60_000);

const root = path.join(__dirname, '..', '..');
const fastModel = (dir: string, ...parts: string[]) => path.join(dir, 'models', 'whisper-tiny.en', ...parts);

async function openVoiceSettings(dataDir: string, extraArgs: string[]) {
  const app = await electron.launch({ args: [root, ...extraArgs], env: { ...process.env, KVLOG_USER_DATA: dataDir, KVLOG_NO_UPDATES: '1' } });
  const page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.locator('.nav').getByRole('button', { name: 'Settings', exact: true }).click();
  const fast = page.locator('.voice-card .voice-model').filter({ hasText: 'Fast' });
  await expect(fast).toBeVisible();
  return { app, fast };
}

test('explains a lost connection and continues the download afterwards', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'kvlog-dl-'));
  try {
    // 1. The big model files live on Hugging Face's file server: make its name impossible to look up.
    const offline = await openVoiceSettings(dataDir, ['--host-resolver-rules=MAP *.hf.co ~NOTFOUND']);
    await offline.fast.getByRole('button', { name: /Download/ }).click();
    await expect(offline.fast).toContainText('could not reach the download server', { timeout: 120_000 });
    await expect(offline.fast).not.toContainText('ERR_NAME_NOT_RESOLVED');
    await offline.app.close();
    // The small files came from huggingface.co itself and are kept.
    expect(existsSync(fastModel(dataDir, 'config.json'))).toBe(true);
    expect(existsSync(fastModel(dataDir, 'onnx', 'encoder_model_quantized.onnx'))).toBe(false);

    // 2. Back online: Download again finishes.
    const online = await openVoiceSettings(dataDir, []);
    await online.fast.getByRole('button', { name: /Download/ }).click();
    await expect(online.fast.getByText('Downloaded')).toBeVisible({ timeout: 6 * 60_000 });
    await online.app.close();
    expect(existsSync(fastModel(dataDir, '.complete'))).toBe(true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
