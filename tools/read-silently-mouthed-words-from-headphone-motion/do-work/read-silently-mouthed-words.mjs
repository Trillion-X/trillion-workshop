// tools/read-silently-mouthed-words-from-headphone-motion/do-work/read-silently-mouthed-words.mjs
//
// The row tool:read-silently-mouthed-words-from-headphone-motion: one function, three jobs, chosen by `do`.
//   train    the person's takes (each a word or sentence mouthed with no sound) -> a model that holds them
//   read     a model and one or more takes -> the words each take is, how sure, and whether it is sure enough to act on
//   measure  the person's takes -> how often they would be read right on a new day (leave one session out) or a new take
//            (leave one take out), at each confidence bar, and a label-permutation p value that says whether the motion
//            tells these words apart better than chance
// A take is { label?, samples: [{ t, rr: [x, y, z], ua: [x, y, z] }], loc?, session? } as tool:record-headphone-motion-on-this-mac
// answers it. Sessions recorded by silent-speech (format ss-dataset v1) are taken as they are, with their sentences as words.
import { NOTHING, SETTINGS, crossValidate, loadModel, permutationTest, summarize, train } from './motion-words.mjs';

/** Takes from `takes` and from ss-dataset `sessions`, and the words each label stands for. */
export function takesOf(input) {
  const takes = [];
  const words = { ...(input.words ?? {}) };
  for (const [i, take] of (input.takes ?? []).entries()) {
    if (!take || !Array.isArray(take.samples)) throw new Error(`takes[${i}] has no samples; each take is { label, samples: [{ t, rr, ua }] }.`);
    takes.push({ label: take.label, samples: take.samples, loc: take.loc, session: take.session });
  }
  for (const [i, session] of (input.sessions ?? []).entries()) {
    if (!session || session.format !== 'ss-dataset' || session.v !== 1 || !Array.isArray(session.clips)) {
      throw new Error(`sessions[${i}] is not an ss-dataset v1 session; give recorded sessions as silent-speech exports them, or give takes.`);
    }
    for (const c of session.classes ?? []) if (c.id && c.sentence && c.id !== NOTHING && !(c.id in words)) words[c.id] = c.sentence;
    const skip = new Set(input.exclude ?? []);
    for (const clip of session.clips) {
      if (skip.has(clip.id)) continue;
      takes.push({ label: clip.label, samples: clip.samples, loc: clip.loc ?? session.device?.loc, session: clip.session ?? session.session });
    }
  }
  return { takes, words };
}

function labelled(takes) {
  takes.forEach((take, i) => {
    if (typeof take.label !== 'string' || !take.label) throw new Error(`takes[${i}] has no label; say which words each training take is (use "${NOTHING}" for a take with nothing said).`);
  });
  return takes;
}

/** Reads one take with a model (a kept model JSON); used by the record row too. */
export function readTake({ model, take }) {
  const reading = loadModel(model).read(take.samples, take.loc);
  return { words: reading.words, label: reading.label, confidence: reading.confidence, accepted: reading.accepted, top: reading.top };
}

export function readSilentlyMouthedWords(input = {}) {
  const job = input.do;
  if (job === 'train') {
    const { takes, words } = takesOf(input);
    labelled(takes);
    if (new Set(takes.map((t) => t.label)).size < 2) throw new Error(`train needs takes of at least 2 labels (a word and "${NOTHING}" works) so it can tell when you said nothing.`);
    const model = train(takes, input.options ?? {}, words);
    const perLabel = {};
    for (const t of takes) perLabel[t.label] = (perLabel[t.label] ?? 0) + 1;
    return { model: model.toJSON(), takes_per_label: perLabel };
  }
  if (job === 'read') {
    if (!input.model) throw new Error('read needs a model; train one first with do "train".');
    const model = loadModel(input.model);
    const { takes } = takesOf(input);
    if (takes.length === 0) throw new Error('read needs takes (each { samples: [{ t, rr, ua }] }).');
    return {
      readings: takes.map((take) => {
        const r = model.read(take.samples, take.loc);
        return { words: r.words, label: r.label, confidence: r.confidence, accepted: r.accepted, top: r.top };
      }),
    };
  }
  if (job === 'measure') {
    const { takes } = takesOf(input);
    labelled(takes);
    const protocol = input.protocol ?? (new Set(takes.map((t) => String(t.session ?? ''))).size >= 2 ? 'session' : 'take');
    if (protocol !== 'session' && protocol !== 'take') throw new Error('protocol is session (leave one session out) or take (leave one take out).');
    const summary = summarize(crossValidate(takes, input.options ?? {}, protocol), protocol);
    const shuffles = input.shuffles ?? SETTINGS.permutations.default;
    if (!(Number.isInteger(shuffles) && shuffles >= 0 && shuffles <= SETTINGS.permutations.max)) throw new Error(`shuffles is a whole number from 0 to ${SETTINGS.permutations.max}.`);
    if (shuffles > 0) summary.signal = permutationTest(takes, input.options ?? {}, protocol, summary.accuracy, shuffles);
    return summary;
  }
  throw new Error('do is train, read or measure.');
}
