import { describe, expect, it } from 'vitest';
import { PhraseIndex, findSpokenReferences, phraseStrength, speechTokens } from '../../shared/voice-match';

const refOf = (text: string) => findSpokenReferences(text).map((r) => ({ ...r.ref, strength: r.strength }));

describe('speechTokens', () => {
  it('turns spoken numbers into digits', () => {
    expect(speechTokens('Psalm one hundred and nineteen verse one hundred five')).toEqual(['psalm', '119', 'verse', '105']);
    expect(speechTokens('Romans eight twenty-eight')).toEqual(['romans', '8', '28']);
    expect(speechTokens('John three sixteen')).toEqual(['john', '3', '16']);
  });

  it('reads written references from online engines', () => {
    expect(speechTokens('John 3:16-18.')).toEqual(['john', '3', 'verse', '16', 'to', '18']);
  });
});

describe('findSpokenReferences', () => {
  it('finds a full spoken reference', () => {
    expect(refOf('Turn with me to John chapter three verse sixteen')).toEqual([
      { book: 43, chapter: 3, verse: 16, endChapter: 3, endVerse: 16, strength: 'strong' }
    ]);
  });

  it('finds short forms and ranges', () => {
    expect(refOf('Romans 8 28')[0]).toMatchObject({ book: 45, chapter: 8, verse: 28, strength: 'strong' });
    expect(refOf('first Corinthians thirteen four to seven')[0]).toMatchObject({ book: 46, chapter: 13, verse: 4, endVerse: 7 });
    expect(refOf('second Timothy three verses sixteen through seventeen')[0]).toMatchObject({ book: 55, chapter: 3, verse: 16, endVerse: 17 });
    expect(refOf('the Song of Solomon two four')[0]).toMatchObject({ book: 22, chapter: 2, verse: 4 });
  });

  it('marks a chapter without a verse as weak', () => {
    expect(refOf('Psalm twenty three')).toEqual([{ book: 19, chapter: 23, verse: null, endChapter: 23, endVerse: null, strength: 'weak' }]);
  });

  it('ignores book names used as ordinary words', () => {
    expect(refOf('John told us that the job is done')).toEqual([]);
    expect(refOf('Mark my words, this is good news')).toEqual([]);
    expect(refOf('it is amazing and he was there')).toEqual([]);
  });

  it('finds several references in one sentence', () => {
    const refs = refOf('read Genesis 1 1 and then John 1 1');
    expect(refs.map((r) => r.book)).toEqual([1, 43]);
  });

  it('accepts a Bible’s own book names', () => {
    const twi = new Map([[43, 'Yohane']]);
    expect(findSpokenReferences('Yohane 3 16', twi)[0].ref).toMatchObject({ book: 43, chapter: 3, verse: 16 });
  });
});

const VERSES = [
  { id: 'John 3:16', text: 'For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.' },
  { id: 'John 3:17', text: 'For God sent not his Son into the world to condemn the world; but that the world through him might be saved.' },
  { id: 'Psalm 23:1', text: 'The LORD is my shepherd; I shall not want.' },
  { id: 'Psalm 23:4', text: 'Yea, though I walk through the valley of the shadow of death, I will fear no evil: for thou art with me; thy rod and thy staff they comfort me.' },
  { id: 'Philippians 4:13', text: 'I can do all things through Christ which strengtheneth me.' },
  { id: 'Proverbs 3:5', text: 'Trust in the LORD with all thine heart; and lean not unto thine own understanding.' }
];
const index = new PhraseIndex(VERSES.map((v) => ({ entry: v.id, text: v.text })));

describe('PhraseIndex', () => {
  it('finds a quoted verse from part of it', () => {
    const [best] = index.search('and the pastor said for God so loved the world that he gave his only begotten son');
    expect(best.entry).toBe('John 3:16');
    expect(phraseStrength(best, 'balanced')).toBe('strong');
  });

  it('matches modern wording against old English', () => {
    const [best] = index.search('though I walk through the valley of the shadow of death I will fear no evil for you are with me');
    expect(best.entry).toBe('Psalm 23:4');
    expect(phraseStrength(best, 'balanced')).toBe('strong');
  });

  it('only suggests when a few words match', () => {
    const [best] = index.search('trust in the lord with');
    expect(best.entry).toBe('Proverbs 3:5');
    expect(phraseStrength(best, 'balanced')).toBe('weak');
    expect(phraseStrength(index.search('trust in the lord with all your heart')[0], 'balanced')).toBe('strong');
  });

  it('finds nothing in ordinary speech', () => {
    const results = index.search('good morning church please be seated and let us pray together');
    expect(results.every((r) => phraseStrength(r, 'balanced') === null)).toBe(true);
  });

  it('can be limited to some entries', () => {
    const [best] = index.search('for God so loved the world', { filter: (id) => id.startsWith('Psalm') });
    expect(best?.entry).not.toBe('John 3:16');
  });
});
