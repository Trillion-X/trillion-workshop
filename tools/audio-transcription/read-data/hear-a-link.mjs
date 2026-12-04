// The existing hear-a-link entry point owns the whole route. A published transcript finishes here without
// discovering or installing yt-dlp, Python, ffmpeg or Whisper. Only a missing published transcript delegates to
// the existing pinned caption reader through the run's narrowly declared host.run right. Only absent captions
// select its personal-model variant, with the existing explicit record-and-hear capability target.
import settings from './published-transcripts.json' with { type: 'json' };
import { readPublishedTranscript } from './read-published-transcript.mjs';
import { publicAddress } from '../../refuse-requests-to-private-addresses/public-address.mjs';
import { personalHearingInput } from './personal-hearing.mjs';

export async function hearALink(input, host, { readPublished = readPublishedTranscript } = {}) {
  if (input && typeof input === 'object' && 'link_reader' in input) {
    throw new Error("link_reader is not an input: a program is never named in a tool's input.");
  }
  publicAddress(input?.url, { schemes: ['https:', 'http:'] });
  const published = await readPublished(input);
  if (published) return published;
  if (typeof host?.run !== 'function') throw new Error("No published transcript was available, and this run was not handed its link-reader fallback.");
  const captions = await host.run(settings.fallback_tool, { ...input, execution: 'captions' });
  if (captions?.needs_hearing !== true) return captions;
  if (captions.reason !== 'no_matching_captions') throw new Error('The link reader did not establish that captions are absent.');
  return host.run(settings.fallback_tool, { ...personalHearingInput(input), execution: 'personal-model' });
}

