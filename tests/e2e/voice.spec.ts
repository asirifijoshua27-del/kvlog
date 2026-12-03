import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Voice detection, end to end: KVLOG listens to a spoken recording through Chromium's fake
// microphone and must show the verses that are said and quoted.
//
// Opt-in, because it downloads the offline speech model (about 77 MB) and needs Windows'
// speech synthesiser to make the recording:
//   set KVLOG_VOICE_E2E=1 && npm run test:e2e -- voice
// KVLOG_VOICE_MODEL_DIR may point to an already downloaded models/whisper-base.en folder.
test.skip(process.env.KVLOG_VOICE_E2E !== '1' || process.platform !== 'win32', 'Set KVLOG_VOICE_E2E=1 on Windows to run the voice test.');
test.setTimeout(8 * 60_000);

let app: ElectronApplication;
let page: Page;
let dataDir: string;

/** A small public-domain King James Bible: John 3 and Psalm 23. */
function writeBible(dir: string): void {
  const john3 = Array.from({ length: 21 }, (_, i) => `Verse ${i + 1} of the third chapter.`);
  john3[15] = 'For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.';
  john3[16] = 'For God sent not his Son into the world to condemn the world; but that the world through him might be saved.';
  const psalm23 = [
    'The LORD is my shepherd; I shall not want.',
    'He maketh me to lie down in green pastures: he leadeth me beside the still waters.',
    'He restoreth my soul: he leadeth me in the paths of righteousness for his name’s sake.',
    'Yea, though I walk through the valley of the shadow of death, I will fear no evil: for thou art with me; thy rod and thy staff they comfort me.',
    'Thou preparest a table before me in the presence of mine enemies: thou anointest my head with oil; my cup runneth over.',
    'Surely goodness and mercy shall follow me all the days of my life: and I will dwell in the house of the LORD for ever.'
  ];
  const bible = {
    format: 'kvlog-bible',
    version: 1,
    abbrev: 'KJV',
    name: 'King James Version (test)',
    source: 'test',
    books: [
      { n: 19, name: 'Psalms', chapters: [...Array.from({ length: 22 }, () => ['…']), psalm23] },
      { n: 43, name: 'John', chapters: [['…'], ['…'], john3] }
    ]
  };
  mkdirSync(path.join(dir, 'bibles'), { recursive: true });
  writeFileSync(path.join(dir, 'bibles', 'kjv.json'), JSON.stringify(bible), 'utf8');
}

/** Speaks the test sermon into a 16 kHz WAV file with Windows' built-in voice. */
function writeSermon(file: string): void {
  const script = `
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.Rate = -1
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, ([System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen), ([System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile('${file.replace(/'/g, "''")}', $fmt)
$p = New-Object System.Speech.Synthesis.PromptBuilder
$p.AppendBreak([TimeSpan]::FromSeconds(2))
$p.AppendText('Good morning church. Please turn with me to John three sixteen.')
$p.AppendBreak([TimeSpan]::FromSeconds(4))
$p.AppendText('And David said, the Lord is my shepherd, I shall not want. He maketh me to lie down in green pastures.')
$p.AppendBreak([TimeSpan]::FromSeconds(4))
$p.AppendText('Amazing grace, how sweet the sound, that saved a wretch like me.')
$p.AppendBreak([TimeSpan]::FromSeconds(2))
$p.AppendText('I once was lost, but now am found. Was blind, but now I see.')
$p.AppendBreak([TimeSpan]::FromSeconds(6))
$s.Speak($p)
$s.Dispose()`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  if (result.status !== 0 || !existsSync(file)) throw new Error(`Could not make the test recording: ${result.stderr}`);
}

test.beforeAll(async () => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'kvlog-voice-'));
  writeBible(dataDir);
  const cached = process.env.KVLOG_VOICE_MODEL_DIR;
  if (cached && existsSync(path.join(cached, '.complete'))) cpSync(cached, path.join(dataDir, 'models', 'whisper-base.en'), { recursive: true });
  const wav = path.join(dataDir, 'sermon.wav');
  writeSermon(wav);
  app = await electron.launch({
    args: [
      path.join(__dirname, '..', '..'),
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${wav}`
    ],
    env: { ...process.env, KVLOG_USER_DATA: dataDir, KVLOG_NO_UPDATES: '1' }
  });
  page = await app.firstWindow();
  await page.waitForSelector('.app', { timeout: 30_000 });
});

test.afterAll(async () => {
  await app?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('downloads the offline speech model', async () => {
  await page.locator('.nav').getByRole('button', { name: 'Settings', exact: true }).click();
  const card = page.locator('.voice-card');
  await expect(card).toBeVisible();
  const standard = card.locator('.voice-model').filter({ hasText: 'Standard' });
  if (!(await standard.getByText('Downloaded').isVisible())) {
    await standard.getByRole('button', { name: /Download/ }).click();
  }
  await expect(standard.getByText('Downloaded')).toBeVisible({ timeout: 6 * 60_000 });
});

test('projects a spoken reference, a quoted verse and a sung song', async () => {
  await page.locator('.nav').getByRole('button', { name: 'Live Studio', exact: true }).click();
  await page.getByRole('button', { name: 'Listen' }).click();
  const strip = page.locator('.voice-strip');
  await expect(strip).toBeVisible();
  await expect(strip).not.toHaveClass(/is-error/, { timeout: 60_000 });

  // "John three sixteen", which recognisers often write as "John 316", goes live.
  await expect(strip.locator('.voice-action.is-live')).toContainText('John 3:16', { timeout: 90_000 });
  const heardFirst = await strip.locator('.voice-heard').textContent();
  console.log('Heard:', heardFirst);

  // "The Lord is my shepherd, I shall not want" is found and goes live too.
  await expect(strip.locator('.voice-action.is-live')).toContainText('Psalms 23:1', { timeout: 90_000 });
  console.log('Heard:', await strip.locator('.voice-heard').textContent());
  console.log('Status:', await strip.locator('.voice-status').textContent());

  // Singing the sample service's Amazing Grace puts it live and follows it to the next slide.
  await expect(strip.locator('.voice-action.is-live')).toContainText('Amazing Grace · slide 1', { timeout: 90_000 });
  await expect(strip.locator('.voice-action.is-live')).toContainText('Amazing Grace · slide 2', { timeout: 60_000 });
  console.log('Heard:', await strip.locator('.voice-heard').textContent());

  // Undo goes back to the slide before.
  await strip.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.statusbar')).toContainText('Amazing Grace · 1/');

  await strip.getByRole('button', { name: 'Stop' }).click();
  await expect(strip).toBeHidden();
});
