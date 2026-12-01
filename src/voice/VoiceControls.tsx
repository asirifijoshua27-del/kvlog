import { useEffect, useRef } from 'react';
import { Loader2, Mic, MicOff, Settings2, Undo2, X } from 'lucide-react';
import { subscribeVoiceLevel, type VoiceController } from './useVoice';

/** Toolbar button: start or stop listening. */
export function VoiceButton({ voice }: { voice: VoiceController }) {
  const { listening, status } = voice;
  const busy = listening && (status?.state === 'starting' || status?.state === 'loading');
  const title = listening ? 'Stop voice detection' : 'Listen: show verses and song slides as they are said or sung';
  return (
    <button
      type="button"
      className={`tool-btn labeled${listening ? ' is-listening' : ''}`}
      aria-pressed={listening}
      title={title}
      onClick={() => (listening ? voice.stop() : void voice.start())}
    >
      {busy ? <Loader2 size={15} className="spin" aria-hidden="true" /> : listening ? <Mic size={15} aria-hidden="true" /> : <MicOff size={15} aria-hidden="true" />}
      <span className="tool-btn-text">{listening ? 'Listening' : 'Listen'}</span>
    </button>
  );
}

function LevelMeter() {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(
    () =>
      subscribeVoiceLevel((level) => {
        if (bar.current) bar.current.style.transform = `scaleX(${Math.max(0.02, level)})`;
      }),
    []
  );
  return (
    <span className="voice-meter" aria-hidden="true">
      <span ref={bar} />
    </span>
  );
}

function secondsAgo(at: number): string {
  const s = Math.round((Date.now() - at) / 1000);
  return s < 5 ? 'just now' : `${s} s ago`;
}

/** The bar under the toolbar while listening: what was heard and what KVLOG did about it. */
export function VoiceStrip({ voice, onOpenSettings }: { voice: VoiceController; onOpenSettings: () => void }) {
  const { listening, status, heard, lastAction } = voice;
  if (!listening && status?.state !== 'error') return null;

  if (status?.state === 'error') {
    return (
      <div className="voice-strip is-error" role="alert">
        <MicOff size={14} aria-hidden="true" />
        <span className="voice-status">{status.message}</span>
        <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
          <Settings2 size={13} aria-hidden="true" />
          Voice settings
        </button>
        <button type="button" className="icon-btn" aria-label="Dismiss" title="Dismiss" onClick={voice.stop}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    );
  }

  const statusText =
    status?.state === 'loading' || status?.state === 'listening' || status?.state === 'reconnecting' ? status.detail : 'Starting…';

  return (
    <div className={`voice-strip${status?.state === 'reconnecting' ? ' is-warn' : ''}`} role="status" aria-live="polite">
      <LevelMeter />
      <span className="voice-status">{statusText}</span>
      <span className="voice-heard" title={heard}>{heard ? `“${heard}”` : 'Waiting for speech…'}</span>
      {lastAction && (
        <span className={`voice-action ${lastAction.kind === 'live' ? 'is-live' : 'is-next'}`}>
          <span className={`tag ${lastAction.kind === 'live' ? 'tag-live' : 'tag-next'}`}>{lastAction.kind === 'live' ? 'Live' : 'Next'}</span>
          <span className="voice-action-label">{lastAction.label}</span>
          <span className="voice-action-time">{secondsAgo(lastAction.at)}</span>
          {lastAction.undo && (
            <button type="button" className="btn btn-sm" onClick={voice.undo} title="Put back what was showing before">
              <Undo2 size={13} aria-hidden="true" />
              Undo
            </button>
          )}
        </span>
      )}
      <button type="button" className="btn btn-sm" onClick={voice.stop}>Stop</button>
    </div>
  );
}
