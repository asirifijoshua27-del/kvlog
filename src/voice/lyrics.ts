// Voice detection for songs: which slide is being sung.
import { PHRASE_THRESHOLDS, PhraseIndex, phraseStrength, type DetectionStrength, type Sensitivity } from '../../shared/voice-match';

export interface LyricEntry {
  itemId: string;
  slideIndex: number;
}

export interface SongLike {
  id: string;
  kind: string;
  slides: { lines: string[] }[];
}

export function buildLyricIndex(items: readonly SongLike[]): PhraseIndex<LyricEntry> {
  const entries: { entry: LyricEntry; text: string }[] = [];
  for (const item of items) {
    if (item.kind !== 'song') continue;
    item.slides.forEach((slide, slideIndex) => {
      const text = slide.lines.join(' ').trim();
      if (text) entries.push({ entry: { itemId: item.id, slideIndex }, text });
    });
  }
  return new PhraseIndex(entries);
}

export interface LyricTarget extends LyricEntry {
  strength: DetectionStrength;
}

/** Words heard last: enough to recognise a line, few enough to follow the singer to the next slide. */
const FOLLOW_WORDS = 9;
const FIND_WORDS = 18;

/**
 * The slide being sung, or null. While a song is live, KVLOG follows it (moving forward to the
 * next repeat of a chorus). Switching to another song needs a clear match, and songs in the
 * current service are preferred.
 */
export function findLyric(
  index: PhraseIndex<LyricEntry>,
  heard: string,
  options: { live: LyricEntry | null; liveIsSong: boolean; planItemIds: ReadonlySet<string>; sensitivity: Sensitivity }
): LyricTarget | null {
  const { live, liveIsSong, planItemIds, sensitivity } = options;
  const t = PHRASE_THRESHOLDS[sensitivity];

  if (live && liveIsSong) {
    const inSong = index.search(heard, { maxWords: FOLLOW_WORDS, limit: 30, filter: (e) => e.itemId === live.itemId });
    const best = inSong[0];
    if (best && best.matched >= t.weak) {
      // Several slides can hold the same words (a repeated chorus): take the next one ahead.
      const tied = inSong.filter((m) => m.matched === best.matched).map((m) => m.entry.slideIndex);
      const ahead = tied.filter((i) => i > live.slideIndex).sort((a, b) => a - b)[0];
      const slideIndex = tied.includes(live.slideIndex) ? live.slideIndex : ahead ?? Math.min(...tied);
      if (slideIndex === live.slideIndex) return null;
      return { itemId: live.itemId, slideIndex, strength: 'strong' };
    }
  }

  const matches = index.search(heard, { maxWords: FIND_WORDS, limit: 30 });
  if (matches.length === 0) return null;
  const inPlan = matches.filter((m) => planItemIds.has(m.entry.itemId));
  const pool = inPlan.length > 0 && inPlan[0].matched >= matches[0].matched - 1 ? inPlan : matches;
  const best = pool[0];
  const strength = phraseStrength(best, sensitivity);
  if (!strength) return null;
  const tied = pool.filter((m) => m.entry.itemId === best.entry.itemId && m.matched === best.matched).map((m) => m.entry.slideIndex);
  const slideIndex = Math.min(...tied);
  if (live && live.itemId === best.entry.itemId && live.slideIndex === slideIndex) return null;
  return { itemId: best.entry.itemId, slideIndex, strength };
}
