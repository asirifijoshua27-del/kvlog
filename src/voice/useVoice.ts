// Voice detection: listens to the preacher or singers and shows the verse or song slide being
// said or sung. Confident matches go live; weaker ones wait in Next for the operator to take.
// Nothing goes live during a blackout or right after the operator changed the screen themselves.
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch } from 'react';
import type { BibleInfo, BibleRef } from '../../shared/bible';
import { findSpokenReferences, phraseStrength, speechTokens, type DetectionStrength, type Sensitivity, type VoiceEngineId, type VoiceModelId, type VoiceSystemState } from '../../shared/voice-match';
import { createItem } from '../data/itemFactory';
import { BIBLE_QUICK_ID, checkReference, readBiblePrefs, scriptureFields } from '../services/bible';
import { getActivePlan, type PresentationAction, type PresentationState } from '../state/presentation';
import { startOfflineEngine, startOnlineEngine, type EngineStatus, type RunningEngine } from './engines';
import { buildLyricIndex, findLyric } from './lyrics';

/** Scripture that voice detection suggests (shown in Next) uses its own item, so the live one is never changed. */
export const VOICE_NEXT_ID = 'bible-voice-next';

export interface VoiceSettings {
  engine: VoiceEngineId;
  model: VoiceModelId;
  /** Microphone device id. '' = the Windows default. */
  micId: string;
  /** Spoken references: "John chapter three verse sixteen". */
  scripture: boolean;
  /** Quoted verses: "For God so loved the world…". */
  quotes: boolean;
  /** Sung lyrics from the song library. */
  songs: boolean;
  /** Show confident matches live. Off = everything waits in Next. */
  auto: boolean;
  sensitivity: Sensitivity;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  engine: 'offline',
  model: 'base.en',
  micId: '',
  scripture: true,
  quotes: true,
  songs: true,
  auto: true,
  sensitivity: 'balanced'
};

const SETTINGS_KEY = 'kvlog.voice';
/** Voice does not take over for this long after the operator changes the screen. */
const OPERATOR_HOLD_MS = 6000;
/** The same verse or slide is not shown again within this time. */
const REPEAT_MS = 60000;
const MIN_GAP_MS = 1200;

function readSettings(): VoiceSettings {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null');
    if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_VOICE_SETTINGS };
    const v = raw as Partial<VoiceSettings>;
    return {
      engine: v.engine === 'online' ? 'online' : 'offline',
      model: v.model === 'tiny.en' ? 'tiny.en' : 'base.en',
      micId: typeof v.micId === 'string' ? v.micId.slice(0, 300) : '',
      scripture: v.scripture !== false,
      quotes: v.quotes !== false,
      songs: v.songs !== false,
      auto: v.auto !== false,
      sensitivity: v.sensitivity === 'careful' || v.sensitivity === 'eager' ? v.sensitivity : 'balanced'
    };
  } catch {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
}

export interface VoiceAction {
  id: number;
  kind: 'live' | 'next';
  label: string;
  at: number;
  undo: (() => void) | null;
}

// Microphone level changes ten times a second; it is kept out of React state so the whole app
// does not redraw that often. The meter subscribes to it directly.
type LevelListener = (level: number) => void;
const levelListeners = new Set<LevelListener>();
export function subscribeVoiceLevel(listener: LevelListener): () => void {
  levelListeners.add(listener);
  return () => levelListeners.delete(listener);
}
const emitLevel = (level: number) => levelListeners.forEach((l) => l(level));

export interface VoiceController {
  settings: VoiceSettings;
  updateSettings: (changes: Partial<VoiceSettings>) => void;
  system: VoiceSystemState | null;
  listening: boolean;
  status: EngineStatus | null;
  /** The last words heard. */
  heard: string;
  lastAction: VoiceAction | null;
  start: () => Promise<void>;
  stop: () => void;
  undo: () => void;
}

type Target =
  | { kind: 'scripture'; ref: BibleRef; strength: DetectionStrength; key: string }
  | { kind: 'song'; itemId: string; slideIndex: number; strength: DetectionStrength; key: string };

const lastWords = (text: string, n: number) => text.split(/\s+/).filter(Boolean).slice(-n).join(' ');
const refKey = (r: BibleRef) => `v:${r.book}:${r.chapter}:${r.verse ?? ''}-${r.endVerse ?? ''}`;

export function useVoice(state: PresentationState, dispatch: Dispatch<PresentationAction>): VoiceController {
  const [settings, setSettings] = useState<VoiceSettings>(readSettings);
  const [system, setSystem] = useState<VoiceSystemState | null>(null);
  const [listening, setListening] = useState(false);
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [heard, setHeard] = useState('');
  const [lastAction, setLastAction] = useState<VoiceAction | null>(null);

  const stateRef = useRef(state);
  stateRef.current = state;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const engineRef = useRef<RunningEngine | null>(null);
  const startToken = useRef(0);
  const biblesRef = useRef<BibleInfo[]>([]);
  const phrases = useRef<string[]>([]);
  const current = useRef('');
  const recent = useRef(new Map<string, number>());
  const expectedLive = useRef<string | null>(null);
  const operatorAt = useRef(0);
  const lastLiveAt = useRef(0);
  const actionId = useRef(0);
  const quoteBusy = useRef(false);
  /** Words that arrived while a search was running: searched as soon as it ends, never dropped. */
  const quoteWaiting = useRef<string | null>(null);
  const quoteWordsSeen = useRef(0);

  useEffect(() => {
    if (!window.kvlog) return;
    window.kvlog.getVoiceState().then(setSystem).catch(() => undefined);
    return window.kvlog.onVoiceState(setSystem);
  }, []);

  const updateSettings = useCallback((changes: Partial<VoiceSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...changes };
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
      } catch {
        // Kept until KVLOG closes.
      }
      return next;
    });
  }, []);

  // Notice when the operator changes the screen, so voice does not fight them.
  const livePointer = state.live ? `${state.live.itemId}#${state.live.slideIndex}` : '';
  useEffect(() => {
    if (expectedLive.current !== null && expectedLive.current === livePointer) {
      expectedLive.current = null;
      return;
    }
    operatorAt.current = Date.now();
  }, [livePointer, state.blackout]);

  const lyricIndex = useMemo(() => buildLyricIndex(state.library), [state.library]);
  const lyricIndexRef = useRef(lyricIndex);
  lyricIndexRef.current = lyricIndex;

  const record = useCallback((kind: VoiceAction['kind'], label: string, undo: (() => void) | null) => {
    actionId.current += 1;
    setLastAction({ id: actionId.current, kind, label, at: Date.now(), undo });
  }, []);

  /** Live when sure and allowed; otherwise queued in Next. */
  const chooseMode = useCallback((strength: DetectionStrength): 'live' | 'next' => {
    const s = stateRef.current;
    const now = Date.now();
    const allowed = settingsRef.current.auto && strength === 'strong' && !s.blackout && now - operatorAt.current > OPERATOR_HOLD_MS && now - lastLiveAt.current > MIN_GAP_MS;
    return allowed ? 'live' : 'next';
  }, []);

  const goLive = useCallback((itemId: string, slideIndex: number) => {
    expectedLive.current = `${itemId}#${slideIndex}`;
    lastLiveAt.current = Date.now();
    dispatch({ type: 'goLive', itemId, slideIndex });
  }, [dispatch]);

  const undoTo = useCallback((previous: { itemId: string; slideIndex: number } | null, quick: { title: string; subtitle: string; content: string } | null) => () => {
    if (quick) dispatch({ type: 'updateItem', itemId: BIBLE_QUICK_ID, changes: quick });
    const s = stateRef.current;
    if (previous && s.library.some((i) => i.id === previous.itemId)) dispatch({ type: 'goLive', itemId: previous.itemId, slideIndex: previous.slideIndex });
    else dispatch({ type: 'clear' });
    setLastAction(null);
  }, [dispatch]);

  const act = useCallback(async (target: Target) => {
    const now = Date.now();
    const seen = recent.current.get(target.key);
    if (seen && now - seen < REPEAT_MS) return;
    recent.current.set(target.key, now);
    const s = stateRef.current;
    const previous = s.live ? { ...s.live } : null;

    if (target.kind === 'song') {
      const item = s.library.find((i) => i.id === target.itemId);
      if (!item) return;
      const label = `${item.title} · slide ${target.slideIndex + 1}`;
      if (chooseMode(target.strength) === 'live') {
        goLive(target.itemId, target.slideIndex);
        record('live', label, undoTo(previous, null));
      } else {
        dispatch({ type: 'setPreview', itemId: target.itemId, slideIndex: target.slideIndex });
        record('next', label, null);
      }
      return;
    }

    const fields = await scriptureFields(biblesRef.current, target.ref);
    if (!fields) return;
    const latest = stateRef.current;
    if (chooseMode(target.strength) === 'live') {
      const quick = latest.library.find((i) => i.id === BIBLE_QUICK_ID);
      const before = quick ? { title: quick.title, subtitle: quick.subtitle, content: quick.content } : null;
      if (quick) dispatch({ type: 'updateItem', itemId: BIBLE_QUICK_ID, changes: fields });
      else dispatch({ type: 'createItem', item: createItem('scripture', fields, BIBLE_QUICK_ID), planId: null });
      goLive(BIBLE_QUICK_ID, 0);
      record('live', fields.title, undoTo(previous, before));
    } else {
      if (latest.library.some((i) => i.id === VOICE_NEXT_ID)) dispatch({ type: 'updateItem', itemId: VOICE_NEXT_ID, changes: fields });
      else dispatch({ type: 'createItem', item: createItem('scripture', fields, VOICE_NEXT_ID), planId: null });
      dispatch({ type: 'setPreview', itemId: VOICE_NEXT_ID, slideIndex: 0 });
      record('next', fields.title, null);
    }
  }, [chooseMode, dispatch, goLive, record, undoTo]);

  const searchQuote = useCallback(async (text: string) => {
    const primary = readBiblePrefs(biblesRef.current).primary;
    if (!primary || !window.kvlog) return;
    if (quoteBusy.current) {
      quoteWaiting.current = text;
      return;
    }
    quoteBusy.current = true;
    try {
      const [best, runnerUp] = await window.kvlog.findBibleQuote(primary.id, lastWords(text, 30));
      const strength = phraseStrength(best, settingsRef.current.sensitivity, runnerUp);
      if (best && strength) {
        const ref: BibleRef = { book: best.book, chapter: best.chapter, verse: best.verse, endChapter: best.chapter, endVerse: best.verse };
        await act({ kind: 'scripture', ref, strength, key: refKey(ref) });
      }
    } catch {
      // A failed search only means this phrase is not matched.
    } finally {
      quoteBusy.current = false;
    }
    const waiting = quoteWaiting.current;
    quoteWaiting.current = null;
    if (waiting !== null && waiting !== text) await searchQuote(waiting);
  }, [act]);

  const analyse = useCallback((final: boolean) => {
    const opts = settingsRef.current;
    const s = stateRef.current;
    const said = [...phrases.current.slice(-1), current.current].join(' ').trim();
    if (!said) return;

    const liveItem = s.live ? s.library.find((i) => i.id === s.live!.itemId) : undefined;
    const liveIsSong = liveItem?.kind === 'song';

    if (opts.scripture) {
      const primary = readBiblePrefs(biblesRef.current).primary;
      const names = new Map(primary?.books.map((b) => [b.n, b.name]) ?? []);
      const refs = findSpokenReferences(said, names, (ref) => !primary || checkReference(primary, ref) !== null);
      const tokens = speechTokens(said).length;
      // A reference at the very end of unfinished speech may still be growing ("John 3… 16").
      const usable = refs.filter((r) => final || r.end < tokens).pop();
      if (usable && primary && checkReference(primary, usable.ref) && (usable.strength === 'strong' || final)) {
        void act({ kind: 'scripture', ref: usable.ref, strength: usable.strength, key: refKey(usable.ref) });
        return;
      }
    }

    if (opts.songs && lyricIndexRef.current.size > 0) {
      const sung = [...phrases.current.slice(-2), current.current].join(' ');
      const plan = getActivePlan(s);
      const target = findLyric(lyricIndexRef.current, sung, {
        live: s.live,
        liveIsSong,
        planItemIds: new Set(plan?.itemIds ?? []),
        sensitivity: opts.sensitivity
      });
      if (target) {
        void act({ kind: 'song', itemId: target.itemId, slideIndex: target.slideIndex, strength: target.strength, key: `s:${target.itemId}:${target.slideIndex}:${Math.floor(Date.now() / 8000)}` });
        return;
      }
    }

    // While a song is being sung its words often come from the Bible; only explicit references count then.
    if (opts.quotes && !liveIsSong) {
      const text = [...phrases.current.slice(-2), current.current].join(' ');
      const words = text.split(/\s+/).filter(Boolean).length;
      if (final || words - quoteWordsSeen.current >= 3) {
        quoteWordsSeen.current = final ? 0 : words;
        void searchQuote(text);
      }
    }
  }, [act, searchQuote]);

  const onText = useCallback((text: string, final: boolean) => {
    if (final) {
      if (text) phrases.current = [...phrases.current, text].slice(-6);
      current.current = '';
    } else {
      current.current = text;
    }
    setHeard(lastWords([...phrases.current.slice(-2), current.current].join(' '), 24));
    analyse(final);
  }, [analyse]);

  const stop = useCallback(() => {
    startToken.current += 1;
    engineRef.current?.stop();
    engineRef.current = null;
    setListening(false);
    setStatus(null);
    emitLevel(0);
  }, []);

  const start = useCallback(async () => {
    if (engineRef.current) return;
    const token = ++startToken.current;
    const opts = settingsRef.current;
    setListening(true);
    setStatus({ state: 'starting' });
    phrases.current = [];
    current.current = '';
    setHeard('');
    try {
      if (!window.kvlog) throw new Error('Voice detection needs the KVLOG desktop app.');
      biblesRef.current = await window.kvlog.listBibles();
      const primary = readBiblePrefs(biblesRef.current).primary;
      if (opts.quotes && primary) void window.kvlog.prepareBibleQuotes(primary.id).catch(() => undefined);
      const callbacks = { onText, onLevel: emitLevel, onStatus: (st: EngineStatus) => token === startToken.current && setStatus(st) };
      let engine: RunningEngine;
      if (opts.engine === 'online') {
        const key = await window.kvlog.getVoiceKey();
        if (!key) throw new Error('Add a Deepgram API key in Settings → Voice detection first.');
        engine = await startOnlineEngine(key, opts.micId, callbacks);
      } else {
        const sys = await window.kvlog.getVoiceState();
        if (sys.models[opts.model].state !== 'ready') throw new Error('Download the speech model in Settings → Voice detection first.');
        engine = await startOfflineEngine(`whisper-${opts.model}`, opts.micId, callbacks);
      }
      if (token !== startToken.current) {
        engine.stop();
        return;
      }
      engineRef.current = engine;
    } catch (error) {
      if (token !== startToken.current) return;
      engineRef.current = null;
      setListening(false);
      setStatus({ state: 'error', message: (error as Error).message });
    }
  }, [onText]);

  useEffect(() => () => engineRef.current?.stop(), []);

  const undo = useCallback(() => lastAction?.undo?.(), [lastAction]);

  return { settings, updateSettings, system, listening, status, heard, lastAction, start, stop, undo };
}
