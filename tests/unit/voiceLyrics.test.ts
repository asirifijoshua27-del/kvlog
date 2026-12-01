import { describe, expect, it } from 'vitest';
import { buildLyricIndex, findLyric } from '../../src/voice/lyrics';

const slides = (...texts: string[]) => texts.map((t) => ({ lines: t.split(' / ') }));

const SONGS = [
  {
    id: 'grace',
    kind: 'song',
    slides: slides(
      'Amazing grace how sweet the sound / that saved a wretch like me',
      'I once was lost but now am found / was blind but now I see',
      'Twas grace that taught my heart to fear / and grace my fears relieved',
      'How precious did that grace appear / the hour I first believed'
    )
  },
  {
    id: 'holy',
    kind: 'song',
    slides: slides(
      'Holy holy holy Lord God almighty / early in the morning our song shall rise to thee',
      'Holy holy holy merciful and mighty / God in three persons blessed Trinity',
      'Holy holy holy all the saints adore thee / casting down their golden crowns around the glassy sea',
      'Holy holy holy Lord God almighty / early in the morning our song shall rise to thee'
    )
  },
  { id: 'notice', kind: 'announcement', slides: slides('Amazing grace how sweet the sound') }
];
const index = buildLyricIndex(SONGS);
const none = new Set<string>();

describe('findLyric', () => {
  it('finds the song and slide being sung', () => {
    expect(findLyric(index, 'I once was lost but now am found was blind', { live: null, liveIsSong: false, planItemIds: none, sensitivity: 'balanced' })).toEqual({
      itemId: 'grace',
      slideIndex: 1,
      strength: 'strong'
    });
  });

  it('follows the live song to the next slide', () => {
    const live = { itemId: 'grace', slideIndex: 1 };
    expect(findLyric(index, 'was blind but now I see twas grace that taught my heart', { live, liveIsSong: true, planItemIds: none, sensitivity: 'balanced' })).toMatchObject({
      itemId: 'grace',
      slideIndex: 2
    });
  });

  it('stays put while the live slide is still being sung', () => {
    const live = { itemId: 'grace', slideIndex: 0 };
    expect(findLyric(index, 'amazing grace how sweet the sound that saved', { live, liveIsSong: true, planItemIds: none, sensitivity: 'balanced' })).toBeNull();
  });

  it('moves forward to the repeat of a chorus', () => {
    const live = { itemId: 'holy', slideIndex: 2 };
    expect(findLyric(index, 'holy holy holy Lord God almighty early in the morning', { live, liveIsSong: true, planItemIds: none, sensitivity: 'balanced' })).toMatchObject({
      itemId: 'holy',
      slideIndex: 3
    });
  });

  it('ignores items that are not songs', () => {
    const hit = findLyric(index, 'amazing grace how sweet the sound', { live: null, liveIsSong: false, planItemIds: none, sensitivity: 'balanced' });
    expect(hit?.itemId).toBe('grace');
  });

  it('does not switch songs on a few common words', () => {
    const live = { itemId: 'grace', slideIndex: 0 };
    expect(findLyric(index, 'let us stand and sing to the Lord', { live, liveIsSong: true, planItemIds: none, sensitivity: 'balanced' })).toBeNull();
  });
});
