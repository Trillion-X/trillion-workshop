// src/workspace/media-transcribe.ts
//
// PURPOSE
//   Work out the words said in recordings from the page, with the person's one transcriber. The road to the words (a run
//   of the workflow the person's `recordings` place names, the words read where that transcriber keeps them) is
//   media-transcribe-run.ts, which holds no screen part so it is tested under plain node; this file adds what a screen
//   shows: one progress card for a batch that ends by showing the words. Media's editor Words panel and a file's page
//   both come through here, so a recording is transcribed the same way from anywhere.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The words are the transcriber's own (media-transcribe-run.ts); nothing here keeps a second copy.
//   2. Only an uploaded audio or video file can be transcribed: its bytes are in the person's files (`1f:` identity).
//   3. Progress and the result are shared notifications (tools/ui notify); nothing here draws its own controls.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { notify } from '../../../../ui/show/coss/notifications';
import { copyTextToClipboard } from '../../../../ui/show/clipboard/copy-text.ts';
import { errorWords } from '../../../../ui/show/safe-error-card/sanitize-error-text.ts';
import { transcribeFile } from './media-transcribe-run.ts';

export { transcribeFile, wordsOfRecording } from './media-transcribe-run.ts';
export type { RecordingWords, TimedPassage, TimedWord, Transcript } from './media-transcribe-run.ts';

/** A recording whose words can be worked out here: its bytes are uploaded and it is sound or video. */
export const canTranscribe = (item: { file: string | null; media_kind: string | null; media_type: string | null }) =>
  Boolean(item.file && /^1f:[0-9a-f]{64}$/.test(item.file)) && (['audio', 'video'].includes(item.media_kind ?? '') || /^(audio|video)\//.test(item.media_type ?? ''));

const excerpt = (text: string) => (text.length > 280 ? `${text.slice(0, 277).trimEnd()}…` : text);

/** Transcribe each recording, with one progress card that ends by showing the words; `changed` runs as each finishes. */
export async function transcribeRecordings(items: { file: string; title: string }[], changed: () => void = () => {}): Promise<void> {
  if (!items.length) return;
  const total = items.length;
  const card = notify(total === 1 ? `Transcribing ${items[0].title}` : `Transcribing ${total} recordings`, {
    kind: 'transcription', progress: { value: null, label: total === 1 ? 'Listening for the words' : `0 of ${total} done` },
  });
  let done = 0;
  const heard: { title: string; text: string }[] = [];
  const failed: string[] = [];
  await Promise.all(items.map(async item => {
    try { heard.push({ title: item.title, text: (await transcribeFile(item.file)).text }); } catch (error) { failed.push(`${item.title}: ${errorWords(error)}`); }
    done += 1;
    if (total > 1) card.update({ progress: { value: done / total, label: `${done} of ${total} done` } });
    changed();
  }));
  const said = heard.map(item => (heard.length === 1 ? item.text : `${item.title}\n${item.text}`)).join('\n\n');
  card.finish({
    title: !heard.length ? (total === 1 ? 'The words could not be worked out' : 'No recording could be transcribed')
      : heard.length === 1 ? `What is said in ${heard[0].title}` : `${heard.length} transcripts ready`,
    kind: heard.length ? 'done' : 'error',
    detail: [heard.length ? excerpt(said) : '', ...failed].filter(Boolean).join('\n\n'),
    actions: heard.length ? [{ label: heard.length === 1 ? 'Copy the words' : 'Copy them all', dismisses: false, onAction: async () => { if (!(await copyTextToClipboard(said))) notify('The words could not be copied', { kind: 'error' }); } }] : [],
    timeout: 0,
  });
}
