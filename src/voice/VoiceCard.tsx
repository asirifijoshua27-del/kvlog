import { useEffect, useState, type FormEvent } from 'react';
import { Download, KeyRound, Loader2, Mic, Trash2 } from 'lucide-react';
import { ConfirmButton } from '../components/ConfirmButton';
import { errorMessage } from '../services/desktopBridge';
import { SENSITIVITY_LABELS, VOICE_MODELS, type Sensitivity } from '../../shared/voice-match';
import { listMicrophones } from './engines';
import type { VoiceController } from './useVoice';

const SENSITIVITY_HELP: Record<Sensitivity, string> = {
  careful: 'Needs more words before showing anything. Fewer surprises.',
  balanced: 'Recommended. About six words of a verse or lyric.',
  eager: 'Reacts to shorter phrases. Faster, but more often wrong.'
};

/** Settings → Voice detection. */
export function VoiceCard({ voice }: { voice: VoiceController }) {
  const { settings, updateSettings, system, listening } = voice;
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [keyDraft, setKeyDraft] = useState('');
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const desktop = !!window.kvlog;

  useEffect(() => {
    let active = true;
    listMicrophones().then((list) => active && setMics(list)).catch(() => undefined);
    const refresh = () => void listMicrophones().then((list) => active && setMics(list)).catch(() => undefined);
    navigator.mediaDevices?.addEventListener?.('devicechange', refresh);
    return () => {
      active = false;
      navigator.mediaDevices?.removeEventListener?.('devicechange', refresh);
    };
  }, [listening]);

  const run = async (job: () => Promise<void>, ok?: string) => {
    setMessage(null);
    try {
      await job();
      if (ok) setMessage({ tone: 'ok', text: ok });
    } catch (e) {
      setMessage({ tone: 'error', text: errorMessage(e) });
    }
  };

  const saveKey = (e: FormEvent) => {
    e.preventDefault();
    const key = keyDraft.trim();
    if (!key) return;
    void run(async () => {
      await window.kvlog!.setVoiceKey(key);
      setKeyDraft('');
    }, 'API key saved on this PC.');
  };

  const changeNote = listening ? 'Changes apply the next time you start listening.' : null;

  return (
    <section className="card voice-card">
      <header className="card-head">
        <Mic size={14} aria-hidden="true" />
        <h3>Voice detection</h3>
      </header>
      <div className="card-body form-stack">
        <p className="help">
          Press <strong>Listen</strong> in the toolbar during a service. When the preacher says a reference (“John chapter three verse sixteen”) or quotes a
          verse, or the singers reach the next lines of a song in your library, KVLOG shows it. Confident matches go live; others wait in <strong>Next</strong>.
          English only for now.
        </p>

        <div className="field">
          <span className="field-label">Speech recognition</span>
          <div className="segmented" role="radiogroup" aria-label="Speech recognition">
            <button type="button" role="radio" aria-checked={settings.engine === 'offline'} className={settings.engine === 'offline' ? 'is-active' : ''} onClick={() => updateSettings({ engine: 'offline' })}>
              Offline (this PC)
            </button>
            <button type="button" role="radio" aria-checked={settings.engine === 'online'} className={settings.engine === 'online' ? 'is-active' : ''} onClick={() => updateSettings({ engine: 'online' })}>
              Online (Deepgram)
            </button>
          </div>
          <span className="field-hint">
            {settings.engine === 'offline'
              ? 'Free and private. Works without internet. Reacts about 1–3 seconds after a phrase.'
              : 'Faster and more accurate. Needs internet during the whole service and a paid Deepgram account (about $0.50 per hour of listening).'}
          </span>
        </div>

        {settings.engine === 'offline' && (
          <div className="voice-models">
            {VOICE_MODELS.map((m) => {
              const st = system?.models[m.id] ?? { state: 'missing' as const };
              const chosen = settings.model === m.id;
              return (
                <div key={m.id} className={`voice-model${chosen ? ' is-chosen' : ''}`}>
                  <label className="check">
                    <input type="radio" name="voice-model" checked={chosen} onChange={() => updateSettings({ model: m.id })} />
                    <span>
                      <strong>{m.label}</strong> <span className="field-hint">{m.help}</span>
                    </span>
                  </label>
                  <span className="voice-model-state">
                    {st.state === 'ready' && <span className="ok-text">Downloaded</span>}
                    {st.state === 'downloading' && (
                      <span className="voice-progress">
                        <Loader2 size={13} className="spin" aria-hidden="true" /> {st.percent}%
                      </span>
                    )}
                    {st.state === 'error' && <span className="bad-text">{st.message}</span>}
                  </span>
                  {st.state === 'ready' ? (
                    <ConfirmButton
                      className="btn btn-sm"
                      label={<><Trash2 size={13} aria-hidden="true" /> Delete</>}
                      confirmLabel="Click again to delete"
                      disabled={listening && chosen}
                      onConfirm={() => void run(() => window.kvlog!.deleteVoiceModel(m.id))}
                    />
                  ) : (
                    <button type="button" className="btn btn-sm" disabled={!desktop || st.state === 'downloading'} onClick={() => void run(() => window.kvlog!.downloadVoiceModel(m.id))}>
                      <Download size={13} aria-hidden="true" /> Download ({m.size})
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {settings.engine === 'online' && (
          <form className="field" onSubmit={saveKey}>
            <label className="field-label" htmlFor="voice-key">
              Deepgram API key <span className="field-hint">{system?.hasOnlineKey ? 'A key is saved on this PC.' : 'No key saved yet.'}</span>
            </label>
            <div className="inline-row">
              <input
                id="voice-key"
                className="input mono"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={system?.hasOnlineKey ? 'Paste a new key to replace it' : 'Paste the key from console.deepgram.com'}
                value={keyDraft}
                onChange={(e) => setKeyDraft(e.target.value)}
                style={{ flex: '1 1 260px' }}
              />
              <button type="submit" className="btn" disabled={!desktop || !keyDraft.trim()}>
                <KeyRound size={14} aria-hidden="true" /> Save key
              </button>
              {system?.hasOnlineKey && (
                <ConfirmButton className="btn" label="Remove key" confirmLabel="Click again to remove" onConfirm={() => void run(() => window.kvlog!.setVoiceKey(''), 'API key removed.')} />
              )}
            </div>
            <span className="field-hint">
              {system?.canEncrypt === false ? 'Windows encryption is not available, so the key is kept only until KVLOG closes.' : 'Stored encrypted by Windows on this PC only. Not included in backups.'}
            </span>
          </form>
        )}

        <div className="field">
          <label className="field-label" htmlFor="voice-mic">Microphone</label>
          <select id="voice-mic" className="input" value={settings.micId} onChange={(e) => updateSettings({ micId: e.target.value })}>
            <option value="">Windows default microphone</option>
            {mics.map((m, i) => (
              <option key={m.deviceId} value={m.deviceId}>{m.label || `Microphone ${i + 1}`}</option>
            ))}
            {settings.micId && !mics.some((m) => m.deviceId === settings.micId) && <option value={settings.micId}>Saved microphone (not connected)</option>}
          </select>
          <span className="field-hint">Best: a feed from the sound desk (the pastor’s and lead singer’s mics) rather than a laptop microphone.</span>
        </div>

        <fieldset className="voice-detect">
          <legend className="field-label">Detect</legend>
          <label className="check">
            <input type="checkbox" checked={settings.scripture} onChange={(e) => updateSettings({ scripture: e.target.checked })} />
            Bible references that are said (“Romans eight twenty-eight”)
          </label>
          <label className="check">
            <input type="checkbox" checked={settings.quotes} onChange={(e) => updateSettings({ quotes: e.target.checked })} />
            Verses that are quoted, using the first Bible chosen on the Bible page
          </label>
          <label className="check">
            <input type="checkbox" checked={settings.songs} onChange={(e) => updateSettings({ songs: e.target.checked })} />
            Song lyrics from the library (follows the live song slide by slide)
          </label>
        </fieldset>

        <div className="field">
          <span className="field-label">How sure before showing</span>
          <div className="segmented" role="radiogroup" aria-label="How sure before showing">
            {(Object.keys(SENSITIVITY_LABELS) as Sensitivity[]).map((s) => (
              <button key={s} type="button" role="radio" aria-checked={settings.sensitivity === s} className={settings.sensitivity === s ? 'is-active' : ''} onClick={() => updateSettings({ sensitivity: s })}>
                {SENSITIVITY_LABELS[s]}
              </button>
            ))}
          </div>
          <span className="field-hint">{SENSITIVITY_HELP[settings.sensitivity]}</span>
        </div>

        <label className="check">
          <input type="checkbox" checked={settings.auto} onChange={(e) => updateSettings({ auto: e.target.checked })} />
          Show confident matches live automatically (off: everything waits in Next for you to take)
        </label>

        {changeNote && <p className="field-hint">{changeNote}</p>}
        {message && <p className={message.tone === 'ok' ? 'ok-text' : 'bad-text'} role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p>}
      </div>
    </section>
  );
}
