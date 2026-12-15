import { VOICE_FORMAT, VOICE_LIMITS } from '../../../shared/types';
import { encodeWav } from '../chat/wav';

/**
 * What Settings asks the owner to say: everyday speech in different moods, about ten seconds each, which is
 * what the voice model imitates best. The casual ones come first, and the words can be changed before
 * recording: a voice that reads out tidy sentences is imitated as one that does.
 */
export const PASSAGES = [
  "Yeah, no, I get you, mate. I'm just saying, if we leave it any later it's gonna be a nightmare, so let's just get it done now and then we can chill.",
  "Right, so basically I was meant to be there at six, yeah, and I'm still at home looking for my keys. Classic. I swear this happens every single time.",
  "Nah, that's actually sick, I'm not gonna lie. I thought it was gonna be rubbish, but I'm well impressed. Like, fair play to you, honestly.",
  'I had a pretty quiet weekend, to be honest. I went for a long walk, got some food on the way home, and then spent far too long trying to decide what to watch.',
  'So, what are you actually doing tomorrow? Because I was thinking we could leave early, grab some breakfast on the way, and still be back before it gets dark.',
  "No way, are you serious? That is brilliant news! I honestly didn't think it was going to happen, but I'm really, really happy for you.",
  "Okay, here's the thing. It isn't broken, it just doesn't work the way you'd expect, and once you see why, the whole thing starts to make a lot more sense.",
  'When I was younger we used to walk down to the river after school. Nobody had a phone, nobody was in a rush, and we would just sit there talking about nothing.',
  "You need three things for this: a large pan, some fresh garlic, and a bit of patience. Heat the oil slowly, don't let it burn, and stir it every minute or so.",
  "I don't know, I'm a bit tired today. It's been a long week, the weather has been awful, and I think I just need a quiet evening and an early night.",
];

/** The first passage not recorded yet, or the first of all once every one has been. */
export function nextPassage(recorded: string[]): number {
  return Math.max(
    0,
    PASSAGES.findIndex((passage) => !recorded.includes(passage)),
  );
}

const stem = (name: string) => name.replace(/\.[^.]*$/, '').toLowerCase();
const isText = (file: { name: string; type: string }) => file.type === 'text/plain' || /\.txt$/i.test(file.name);

/** Each sound file with the text file of the same name, if it came with one. */
export function pairFiles<F extends { name: string; type: string }>(files: F[]): { audio: F; text: F | null }[] {
  const texts = new Map(files.filter(isText).map((file) => [stem(file.name), file]));
  return files
    .filter((file) => !isText(file))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .map((audio) => ({ audio, text: texts.get(stem(audio.name)) ?? null }));
}

/** Any sound file Chromium can decode, as the WAV `voice:add` takes. */
export async function voiceWav(file: File): Promise<Uint8Array<ArrayBuffer>> {
  if (file.size > 64 * 2 ** 20) throw new Error('That file is too large.');
  // Decoding resamples to the context's rate.
  const context = new OfflineAudioContext(1, 1, VOICE_FORMAT.sampleRate);
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error('That isn’t a sound file Locret can read.');
  }
  if (decoded.duration > VOICE_LIMITS.rawSeconds) {
    throw new Error(`That is over a minute long. Keep each recording under ${VOICE_LIMITS.maxSeconds} seconds.`);
  }
  const mono = decoded.getChannelData(0).slice();
  for (let channel = 1; channel < decoded.numberOfChannels; channel++) {
    decoded.getChannelData(channel).forEach((sample, index) => {
      mono[index] = (mono[index] ?? 0) + sample;
    });
  }
  if (decoded.numberOfChannels > 1) {
    mono.forEach((sample, index) => {
      mono[index] = sample / decoded.numberOfChannels;
    });
  }
  return encodeWav(mono, VOICE_FORMAT.sampleRate);
}
