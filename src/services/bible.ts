import { useCallback, useEffect, useState } from 'react';
import { formatReference, superscript, type BibleInfo, type BibleRef } from '../../shared/bible';
import { errorMessage } from './desktopBridge';

export interface BibleLibrary {
  bibles: BibleInfo[] | null;
  /** Download key, 'import', or a Bible id being renamed/deleted. */
  busy: string | null;
  error: string | null;
  clearError: () => void;
  download: (key: string) => Promise<void>;
  importFile: () => Promise<BibleInfo | null>;
  rename: (id: string, abbrev: string, name: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

export function useBibles(): BibleLibrary {
  const [bibles, setBibles] = useState<BibleInfo[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!window.kvlog) {
      setBibles([]);
      return;
    }
    try {
      setBibles(await window.kvlog.listBibles());
    } catch (e) {
      setError(errorMessage(e));
      setBibles([]);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = useCallback(
    async <T,>(label: string, job: () => Promise<T>): Promise<T | null> => {
      setBusy(label);
      setError(null);
      try {
        const result = await job();
        await refresh();
        return result;
      } catch (e) {
        setError(errorMessage(e));
        return null;
      } finally {
        setBusy(null);
      }
    },
    [refresh]
  );

  return {
    bibles,
    busy,
    error,
    clearError: () => setError(null),
    download: async (key) => {
      clearChapterCache(key);
      await run(key, () => window.kvlog!.downloadBible(key));
    },
    importFile: () => run('import', () => window.kvlog!.importBible()),
    rename: async (id, abbrev, name) => {
      await run(id, () => window.kvlog!.renameBible(id, abbrev, name));
    },
    remove: async (id) => {
      clearChapterCache(id);
      await run(id, () => window.kvlog!.deleteBible(id));
    }
  };
}

const chapterCache = new Map<string, Promise<string[]>>();

export function loadChapter(id: string, book: number, chapter: number): Promise<string[]> {
  const key = `${id}:${book}:${chapter}`;
  const hit = chapterCache.get(key);
  if (hit) return hit;
  if (!window.kvlog) return Promise.resolve([]);
  const job = window.kvlog.getBibleChapter(id, book, chapter).catch((e: unknown) => {
    chapterCache.delete(key);
    throw e;
  });
  chapterCache.set(key, job);
  return job;
}

function clearChapterCache(id: string): void {
  for (const key of chapterCache.keys()) if (key.startsWith(`${id}:`)) chapterCache.delete(key);
}

export interface PassageVerse {
  chapter: number;
  verse: number;
  text: string;
}

export async function loadPassage(bible: BibleInfo, ref: BibleRef): Promise<PassageVerse[]> {
  const book = bible.books.find((b) => b.n === ref.book);
  if (!book) return [];
  const out: PassageVerse[] = [];
  const last = Math.min(ref.endChapter, book.verses.length, ref.chapter + 20);
  for (let c = ref.chapter; c <= last; c++) {
    const verses = await loadChapter(bible.id, ref.book, c);
    const from = c === ref.chapter && ref.verse !== null ? ref.verse : 1;
    const to = c === ref.endChapter && ref.endVerse !== null ? ref.endVerse : verses.length;
    for (let v = from; v <= Math.min(to, verses.length); v++) {
      if (verses[v - 1]) out.push({ chapter: c, verse: v, text: verses[v - 1] });
    }
  }
  return out;
}

/**
 * Turns verses into scripture-item text: one slide per `perSlide` verses, one line per verse.
 * With a second translation, a "||" line puts it in a second column.
 */
export function buildScriptureContent(primary: PassageVerse[], secondary: PassageVerse[] | null, perSlide: number, numbers: boolean): string {
  const line = (v: PassageVerse) => (numbers ? `${superscript(v.verse)} ${v.text}` : v.text);
  const byKey = new Map((secondary ?? []).map((v) => [`${v.chapter}:${v.verse}`, v]));
  const slides: string[] = [];
  for (let i = 0; i < primary.length; i += perSlide) {
    const group = primary.slice(i, i + perSlide);
    const left = group.map(line);
    if (!secondary) {
      slides.push(left.join('\n'));
      continue;
    }
    const right = group.map((v) => byKey.get(`${v.chapter}:${v.verse}`)).filter((v): v is PassageVerse => !!v).map(line);
    slides.push([...left, '||', ...right].join('\n'));
  }
  return slides.join('\n\n');
}

// ----- Shared with voice detection -----

/** The library item that "Show live" (and voice detection) reuses for quick look-ups. */
export const BIBLE_QUICK_ID = 'bible-live';

function readPref<T extends string | number | boolean>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const value: unknown = JSON.parse(raw);
    return typeof value === typeof fallback ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

/** The translations and layout chosen on the Bible page. */
export function readBiblePrefs(bibles: BibleInfo[]): { primary: BibleInfo | null; secondary: BibleInfo | null; perSlide: number; numbers: boolean } {
  const primaryId = readPref('kvlog.bible.primary', '');
  const secondaryId = readPref('kvlog.bible.secondary', '');
  const primary = bibles.find((b) => b.id === primaryId) ?? bibles[0] ?? null;
  const secondary = secondaryId && secondaryId !== primary?.id ? bibles.find((b) => b.id === secondaryId) ?? null : null;
  return { primary, secondary, perSlide: readPref('kvlog.bible.perSlide', 2), numbers: readPref('kvlog.bible.verseNumbers', true) };
}

/** Keeps a reference inside the Bible (a chapter or verse that does not exist is refused). */
export function checkReference(bible: BibleInfo, ref: BibleRef): BibleRef | null {
  const book = bible.books.find((b) => b.n === ref.book);
  const verses = book?.verses[ref.chapter - 1];
  if (!book || !verses) return null;
  if (ref.verse === null) return { ...ref, endChapter: ref.chapter, endVerse: null };
  if (ref.verse > verses) return null;
  return { ...ref, endChapter: ref.chapter, endVerse: Math.min(Math.max(ref.endVerse ?? ref.verse, ref.verse), verses) };
}

/** Title, subtitle and text for a scripture item, laid out like the Bible page does it. */
export async function scriptureFields(bibles: BibleInfo[], ref: BibleRef): Promise<{ title: string; subtitle: string; content: string } | null> {
  const prefs = readBiblePrefs(bibles);
  if (!prefs.primary) return null;
  const checked = checkReference(prefs.primary, ref);
  if (!checked) return null;
  const book = prefs.primary.books.find((b) => b.n === checked.book);
  const [primary, secondary] = await Promise.all([loadPassage(prefs.primary, checked), prefs.secondary ? loadPassage(prefs.secondary, checked) : Promise.resolve(null)]);
  if (primary.length === 0) return null;
  return {
    title: formatReference(checked, book?.name ?? ''),
    subtitle: [prefs.primary.abbrev, prefs.secondary?.abbrev].filter(Boolean).join(' | '),
    content: buildScriptureContent(primary, secondary, prefs.perSlide, prefs.numbers)
  };
}
