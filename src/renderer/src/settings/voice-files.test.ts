import { describe, expect, it } from 'vitest';
import { VOICE_LIMITS } from '../../../shared/types';
import { nextPassage, PASSAGES, pairFiles } from './voice-files';

const file = (name: string, type = '') => ({ name, type });

describe('voice files', () => {
  it('pairs each recording with the text file of the same name, in the order people number them', () => {
    const files = [file('10.wav'), file('2.WAV'), file('2.txt', 'text/plain'), file('notes.txt'), file('a.b.m4a')];
    expect(pairFiles([...files, file('A.B.TXT')]).map(({ audio, text }) => [audio.name, text?.name ?? null])).toEqual([
      ['2.WAV', '2.txt'],
      ['10.wav', null],
      ['a.b.m4a', 'A.B.TXT'],
    ]);
  });

  it('asks for the passages in turn, and starts over once all are recorded', () => {
    expect(nextPassage([])).toBe(0);
    expect(nextPassage([PASSAGES[0] ?? '', PASSAGES[2] ?? ''])).toBe(1);
    expect(nextPassage(PASSAGES)).toBe(0);
    expect(PASSAGES.every((passage) => passage.length <= VOICE_LIMITS.transcriptChars)).toBe(true);
  });
});
