// The public hear-a-link alias selects this route through its adopted execution owner. A published transcript finishes here without
// discovering or installing yt-dlp, Python, ffmpeg or Whisper. Only a missing published transcript delegates to
// the existing pinned caption reader through the run's narrowly declared host.run right. Only absent captions
// in an explicitly admitted personal-model request selects its personal-model fallback, with the existing
// record-and-hear capability target. Portable requests never escalate after starting on an arbitrary computer.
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
  if (input.execution !== 'personal-model') {
    throw new Error('No matching published transcript or captions were available. To hear the audio, call tool:hear-a-link with execution: "personal-model", model_path and the existing record-and-hear target at computer.start-a-program. This selects a capable computer before the operation starts.');
  }
  return host.run(settings.fallback_tool, { ...personalHearingInput(input), execution: 'personal-model' });
}

