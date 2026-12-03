// Voice detection: turning what a preacher or singer says into a Bible reference, a quoted
// verse or a song slide. Pure functions, used by the main process (searching a whole Bible)
// and the UI (references and song lyrics). No speech recognition happens here: the input is
// the text a speech engine heard.
import { BIBLE_BOOKS, normalizeBookName, type BibleRef } from './bible';

// ----- Words and numbers -----

const UNITS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const ORDINAL_PREFIX: Record<string, string> = { first: '1', '1st': '1', second: '2', '2nd': '2', third: '3', '3rd': '3' };

/** Lower case words, with spoken numbers turned into digits ("one hundred and nineteen" -> "119"). */
export function speechTokens(text: string): string[] {
  const raw = text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/(\d)\s*:\s*(\d)/g, '$1 verse $2')
    .replace(/(\d)\s*[-–—]\s*(\d)/g, '$1 to $2')
    .replace(/([a-z])-([a-z])/g, '$1 $2')
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean);

  const out: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const parsed = readNumber(raw, i);
    if (parsed) {
      out.push(String(parsed.value));
      i = parsed.next;
    } else {
      out.push(raw[i]);
      i += 1;
    }
  }
  return out;
}

/** Reads one spoken number starting at `i`. "three sixteen" is two numbers, "twenty three" one. */
function readNumber(words: string[], i: number): { value: number; next: number } | null {
  const w = words[i];
  if (/^\d+$/.test(w)) return { value: Number(w), next: i + 1 };
  let value: number;
  let next = i + 1;
  if (w in UNITS) {
    value = UNITS[w];
  } else if (w in TENS) {
    value = TENS[w];
    const unit = words[next];
    if (unit && unit in UNITS && UNITS[unit] > 0 && UNITS[unit] < 10) {
      value += UNITS[unit];
      next += 1;
    }
    return { value, next };
  } else {
    return null;
  }
  // "one hundred (and) nineteen"
  if (words[next] === 'hundred' && value > 0 && value < 10) {
    value *= 100;
    next += 1;
    let k = next;
    if (words[k] === 'and') k += 1;
    const rest = words[k] !== undefined ? readNumber(words, k) : null;
    if (rest && rest.value < 100) return { value: value + rest.value, next: rest.next };
  }
  return { value, next };
}

// ----- Spoken Bible references -----

/**
 * Spoken book names. Only full names (and a few spoken variants): abbreviations such as "is",
 * "am" or "job" are ordinary English words and would fire on every sentence.
 */
const SPOKEN_BOOKS = new Map<string, number>();
for (const book of BIBLE_BOOKS) SPOKEN_BOOKS.set(normalizeBookName(book.name), book.n);
for (const [name, n] of [
  ['psalm', 19], ['songofsongs', 22], ['revelations', 66], ['canticles', 22], ['songofsolomon', 22]
] as const) SPOKEN_BOOKS.set(name, n);

export type DetectionStrength = 'strong' | 'weak';

export interface SpokenReference {
  ref: BibleRef;
  /** strong: book, chapter and verse were said. weak: book and chapter only. */
  strength: DetectionStrength;
  /** Index of the token just after the reference, so the same words are not used twice. */
  end: number;
}

function bookAt(tokens: string[], i: number, local: ReadonlyMap<string, number>): { book: number; next: number } | null {
  // Longest first: "song of solomon", "1 john" before "john".
  for (let len = 4; len >= 1; len--) {
    if (i + len > tokens.length) continue;
    const words = tokens.slice(i, i + len);
    if (words[0] in ORDINAL_PREFIX) words[0] = ORDINAL_PREFIX[words[0]];
    if (len > 1 && /^[123]$/.test(words[0]) === false && words.some((w) => /^\d+$/.test(w))) continue;
    const key = normalizeBookName(words.join(' '));
    const n = SPOKEN_BOOKS.get(key) ?? local.get(key);
    if (n) return { book: n, next: i + len };
  }
  return null;
}

const CHAPTER_WORDS = new Set(['chapter', 'chapters', 'chap']);
const VERSE_WORDS = new Set(['verse', 'verses', 'vs', 'v']);
const RANGE_WORDS = new Set(['to', 'through', 'thru', 'till', 'until', 'and']);

const isNum = (t: string | undefined): t is string => t !== undefined && /^\d{1,3}$/.test(t);

/** Without a Bible to check against: the largest chapter and verse numbers there are. */
const roughlyValid = (ref: BibleRef) => ref.chapter >= 1 && ref.chapter <= 150 && (ref.verse === null || (ref.verse >= 1 && ref.verse <= 176));

/**
 * Speech recognisers often write "John three sixteen" as "John 316". Returns the ways the
 * digits can be cut into chapter and verse that exist (3:16 and 31:6; John has no chapter 31).
 */
function splitNumber(book: number, digits: string, isValid: (ref: BibleRef) => boolean): BibleRef[] {
  const out: BibleRef[] = [];
  for (let cut = 1; cut < digits.length; cut++) {
    const c = digits.slice(0, cut);
    const v = digits.slice(cut);
    if (c.startsWith('0') || v.startsWith('0')) continue;
    const ref: BibleRef = { book, chapter: Number(c), verse: Number(v), endChapter: Number(c), endVerse: Number(v) };
    if (roughlyValid(ref) && isValid(ref)) out.push(ref);
  }
  return out;
}

/**
 * Finds references like "John chapter three verse sixteen", "Romans 8 28", "John 316",
 * "first Corinthians thirteen four to seven" or "Psalm 23" in what was heard.
 * `isValid` checks a reference against the Bible in use (does John 31:6 exist?).
 */
export function findSpokenReferences(
  text: string,
  localNames?: ReadonlyMap<number, string>,
  isValid: (ref: BibleRef) => boolean = () => true
): SpokenReference[] {
  const tokens = speechTokens(text);
  const local = new Map<string, number>();
  if (localNames) for (const [n, name] of localNames) local.set(normalizeBookName(name), n);
  const found: SpokenReference[] = [];
  let i = 0;
  while (i < tokens.length) {
    const hit = bookAt(tokens, i, local);
    if (!hit) {
      i += 1;
      continue;
    }
    let k = hit.next;
    const saidChapter = CHAPTER_WORDS.has(tokens[k]);
    if (saidChapter) k += 1;
    if (!isNum(tokens[k]) && !/^\d{4}$/.test(tokens[k] ?? '')) {
      i = hit.next;
      continue;
    }
    const chapterDigits = tokens[k];
    let chapter = Number(chapterDigits);
    k += 1;
    let verse: number | null = null;
    if (VERSE_WORDS.has(tokens[k]) && isNum(tokens[k + 1])) {
      verse = Number(tokens[k + 1]);
      k += 2;
    } else if (isNum(tokens[k])) {
      verse = Number(tokens[k]);
      k += 1;
    } else if (!saidChapter && tokens[k] === 'to' && isNum(tokens[k + 1])) {
      // "John 3-16" as a recogniser writes "John three sixteen".
      const asVerse: BibleRef = { book: hit.book, chapter, verse: Number(tokens[k + 1]), endChapter: chapter, endVerse: Number(tokens[k + 1]) };
      if (roughlyValid(asVerse) && isValid(asVerse)) {
        verse = asVerse.verse;
        k += 2;
      }
    }
    let merged: DetectionStrength | null = null;
    if (verse === null && !saidChapter) {
      const whole: BibleRef = { book: hit.book, chapter, verse: null, endChapter: chapter, endVerse: null };
      if (!(roughlyValid(whole) && isValid(whole))) {
        const options = splitNumber(hit.book, chapterDigits, isValid);
        if (options.length > 0) {
          chapter = options[0].chapter;
          verse = options[0].verse;
          // 1:11 or 11:1? Only one way makes sense: show it. Otherwise only suggest it.
          merged = options.length === 1 ? 'strong' : 'weak';
        }
      }
    }
    let endVerse: number | null = verse;
    if (verse !== null && RANGE_WORDS.has(tokens[k])) {
      let j = k + 1;
      if (VERSE_WORDS.has(tokens[j])) j += 1;
      if (isNum(tokens[j]) && Number(tokens[j]) > verse && Number(tokens[j]) - verse <= 40) {
        endVerse = Number(tokens[j]);
        k = j + 1;
      }
    }
    const ref: BibleRef = { book: hit.book, chapter, verse, endChapter: chapter, endVerse };
    if (roughlyValid(ref)) {
      found.push({
        ref,
        strength: merged ?? (verse === null ? 'weak' : 'strong'),
        end: k
      });
    }
    i = k;
  }
  return found;
}

// ----- Phrase search (quoted verses and sung lyrics) -----

/** Old and modern forms count as the same word, so "Thou art my shepherd" finds "You are…". */
const SAME_WORD: Record<string, string> = {
  thee: 'you', thou: 'you', ye: 'you', thy: 'your', thine: 'your', yours: 'your',
  hath: 'has', hast: 'has', have: 'has', doth: 'does', dost: 'does', do: 'does', did: 'does',
  shalt: 'shall', will: 'shall', wilt: 'shall', art: 'are', is: 'are', am: 'are', was: 'are', were: 'are', be: 'are',
  saith: 'says', said: 'says', say: 'says', unto: 'to', upon: 'on', whosoever: 'whoever', o: 'oh',
  lord: 'lord', god: 'god', jesus: 'jesus', christ: 'christ'
};

/** Words used for phrase search: lower case letters and digits, old forms made modern. */
export function phraseWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, ' ')
    .replace(/'s\b/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => SAME_WORD[w] ?? w);
}

const BUCKET_BITS = 20;
const BUCKETS = 1 << BUCKET_BITS;

function hashTrigram(a: string, b: string, c: string): number {
  let h = 0x811c9dc5;
  const s = `${a} ${b} ${c}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) & (BUCKETS - 1);
}

function trigramKeys(words: string[]): string[] {
  const keys: string[] = [];
  for (let i = 0; i + 2 < words.length; i++) keys.push(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return keys;
}

export interface PhraseMatch<T> {
  entry: T;
  /**
   * How many three-word runs of what was heard appear in the entry. With weighCommon, common
   * runs count for a half or a quarter.
   */
  matched: number;
  /** matched / the smaller of (runs heard, runs in the entry). 1 = every possible run matched. */
  coverage: number;
}

/**
 * A compact search index over many short texts (every verse of a Bible, or every song slide).
 * Each text is cut into overlapping three-word runs; what was heard is looked up the same way.
 */
export class PhraseIndex<T> {
  private readonly entries: T[];
  private readonly texts: string[];
  private readonly offsets: Uint32Array;
  private readonly postings: Uint32Array;
  private readonly weighCommon: boolean;

  /** weighCommon: count runs found in many entries for less (for a whole Bible, not songs). */
  constructor(items: Iterable<{ entry: T; text: string }>, { weighCommon = false }: { weighCommon?: boolean } = {}) {
    this.weighCommon = weighCommon;
    this.entries = [];
    this.texts = [];
    const hashes: Uint32Array[] = [];
    const counts = new Uint32Array(BUCKETS + 1);
    for (const { entry, text } of items) {
      const words = phraseWords(text);
      const unique = new Set<number>();
      for (let i = 0; i + 2 < words.length; i++) unique.add(hashTrigram(words[i], words[i + 1], words[i + 2]));
      this.entries.push(entry);
      this.texts.push(text);
      hashes.push(Uint32Array.from(unique));
      for (const h of unique) counts[h + 1] += 1;
    }
    for (let b = 1; b <= BUCKETS; b++) counts[b] += counts[b - 1];
    this.offsets = counts;
    this.postings = new Uint32Array(counts[BUCKETS]);
    const fill = counts.slice(0, BUCKETS);
    hashes.forEach((list, id) => {
      for (const h of list) this.postings[fill[h]++] = id;
    });
  }

  get size(): number {
    return this.entries.length;
  }

  /**
   * How much a matching three-word run counts. Runs found in many entries ("of the lord",
   * "house of the") say little about which one was meant, so they count for less.
   */
  private weight(key: string): number {
    const [a, b, c] = key.split(' ');
    const h = hashTrigram(a, b, c);
    const used = this.offsets[h + 1] - this.offsets[h];
    if (!this.weighCommon) return 1;
    return used <= 25 ? 1 : used <= 250 ? 0.5 : 0.25;
  }

  /** Best matches for the last `maxWords` words heard, best first. */
  search(heard: string, { maxWords = 30, limit = 3, filter }: { maxWords?: number; limit?: number; filter?: (entry: T) => boolean } = {}): PhraseMatch<T>[] {
    const words = phraseWords(heard).slice(-maxWords);
    if (words.length < 3) return [];
    const heardKeys = new Set(trigramKeys(words));
    const votes = new Map<number, number>();
    for (let i = 0; i + 2 < words.length; i++) {
      const h = hashTrigram(words[i], words[i + 1], words[i + 2]);
      const seen = new Set<number>();
      for (let p = this.offsets[h]; p < this.offsets[h + 1]; p++) {
        const id = this.postings[p];
        if (seen.has(id)) continue;
        seen.add(id);
        votes.set(id, (votes.get(id) ?? 0) + 1);
      }
    }
    const candidates = [...votes.entries()]
      .filter(([id]) => !filter || filter(this.entries[id]))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12);
    const heardList = trigramKeys(words);
    const results: PhraseMatch<T>[] = [];
    for (const [id] of candidates) {
      // Check the real words: different runs can share a bucket.
      const entryKeys = new Set(trigramKeys(phraseWords(this.texts[id])));
      let matched = 0;
      let runs = 0;
      for (const key of heardKeys) {
        if (!entryKeys.has(key)) continue;
        runs += 1;
        matched += this.weight(key);
      }
      if (runs === 0) continue;
      // Measured over the stretch of speech that matched, so talk before and after a quote
      // ("church, listen: … amen") does not make it look less sure.
      const first = heardList.findIndex((key) => entryKeys.has(key));
      let last = heardList.length - 1;
      while (!entryKeys.has(heardList[last])) last -= 1;
      const span = new Set(heardList.slice(first, last + 1)).size;
      const coverage = runs / Math.max(1, Math.min(span, entryKeys.size));
      results.push({ entry: this.entries[id], matched: Math.round(matched * 4) / 4, coverage });
    }
    return results.sort((a, b) => b.matched - a.matched || b.coverage - a.coverage).slice(0, limit);
  }
}

// ----- How sure is sure enough -----

export type Sensitivity = 'careful' | 'balanced' | 'eager';

export const SENSITIVITY_LABELS: Record<Sensitivity, string> = {
  careful: 'Careful',
  balanced: 'Balanced',
  eager: 'Eager'
};

/** Three-word runs that must match before a quote or lyric is shown (strong) or suggested (weak). */
export const PHRASE_THRESHOLDS: Record<Sensitivity, { strong: number; weak: number; coverage: number }> = {
  careful: { strong: 5, weak: 3, coverage: 0.6 },
  balanced: { strong: 4, weak: 3, coverage: 0.5 },
  eager: { strong: 3, weak: 2, coverage: 0.4 }
};

/**
 * strong, weak or null, for a phrase match at this sensitivity. When the next best match is
 * almost as good (the same words are in several verses), it is only a suggestion.
 */
export function phraseStrength(
  match: { matched: number; coverage: number } | null | undefined,
  sensitivity: Sensitivity,
  runnerUp?: { matched: number } | null
): DetectionStrength | null {
  if (!match) return null;
  const t = PHRASE_THRESHOLDS[sensitivity];
  const clear = !runnerUp || runnerUp.matched < match.matched * 0.8;
  if (match.matched >= t.strong && match.coverage >= t.coverage && clear) return 'strong';
  if (match.matched >= t.weak) return 'weak';
  return null;
}

// ----- Shared with the main process -----

export interface VerseLocation {
  book: number;
  chapter: number;
  verse: number;
}

export interface QuoteMatch extends VerseLocation {
  matched: number;
  coverage: number;
}

export type VoiceEngineId = 'offline' | 'online';

/** Whisper models KVLOG can download for offline listening (English only). */
export interface VoiceModelInfo {
  id: VoiceModelId;
  label: string;
  help: string;
  /** Approximate download size, for the button. */
  size: string;
}

export type VoiceModelId = 'base.en' | 'tiny.en';

export const VOICE_MODELS: VoiceModelInfo[] = [
  { id: 'base.en', label: 'Standard', help: 'Better at names and quiet speech. Best for most PCs.', size: 'about 77 MB' },
  { id: 'tiny.en', label: 'Fast', help: 'For older or slower PCs. Makes more mistakes.', size: 'about 41 MB' }
];

export type VoiceModelStatus =
  | { state: 'missing' }
  | { state: 'downloading'; percent: number }
  | { state: 'ready' }
  | { state: 'error'; message: string };

export interface VoiceSystemState {
  models: Record<VoiceModelId, VoiceModelStatus>;
  /** An online speech service key is saved on this PC. */
  hasOnlineKey: boolean;
  /** Keys are encrypted by Windows. When false, a key is kept only until KVLOG closes. */
  canEncrypt: boolean;
}
