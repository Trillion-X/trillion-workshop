// tools/audio-transcription/batch/content-kind.mjs
//
// What a recording is, read from its own words: measured first (words a minute, the share of the recording with speech in it,
// the longest silence), then one judgment from the words through tool:ask-a-model (never a model called directly), and the
// answer written onto the recording's things row as facts.content_kind with its measures and made_by. The words of the
// vocabulary, the job, the measures' bounds and the excerpt size are the request's DATA (`content_kind`); nothing here names
// an owner, a table or a kind of recording.
//
//   content_kind: { job, vocabulary: [word, ...], made_by, max_tokens? (2000: the model may think before it answers), excerpt_words?, question?, ask_computer? (the
//   computer that runs the model call; none runs it on this computer, which is where the model route is) }
//
// Used by transcribe-an-owners-recordings.mjs, after a recording's words are heard and before its keep, so the keep's
// `segment.only_when` can read the kind. A judgment that did not come, or came in a word outside the vocabulary, leaves the
// recording with no kind (never a guessed one) and the keep step then keeps nothing the filter guards.

/** The deterministic measures of a heard recording (pure). `segments` carry `words` with start and end seconds. */
export function measuresOf(segments, { seconds } = {}) {
  const words = segments.flatMap(s => (s.words?.length ? s.words : [{ start: s.start, end: s.end, text: s.text }]))
    .filter(w => Number.isFinite(w.start) && Number.isFinite(w.end)).sort((a, b) => a.start - b.start);
  const count = segments.flatMap(s => (s.words?.length ? s.words : String(s.text ?? '').split(/\s+/).filter(Boolean))).length;
  const length = Number.isFinite(seconds) && seconds > 0 ? seconds : (words.at(-1)?.end ?? 0);
  if (!words.length || !(length > 0)) return { words: count, seconds: round(length), words_per_minute: 0, speech_share: 0, longest_silence_s: round(length) };
  let spoken = 0, longest = Math.max(0, words[0].start), at = words[0].start, edge = words[0].start;
  // speech time: the union of the words' spans, a gap of a second or more between two words is silence
  for (const w of words) {
    if (w.start - edge >= 1) { spoken += edge - at; at = w.start; }
    longest = Math.max(longest, w.start - edge);
    edge = Math.max(edge, w.end);
  }
  spoken += edge - at;
  longest = Math.max(longest, length - edge);
  return { words: count, seconds: round(length), words_per_minute: round(count / (length / 60)), speech_share: round(Math.min(1, spoken / length)), longest_silence_s: round(longest) };
}
const round = n => Math.round(n * 100) / 100;

const wordsOf = (segments, limit) => {
  const text = segments.map(s => String(s.text).trim()).filter(Boolean).join(' ').split(/\s+/);
  return text.length <= limit ? text.join(' ') : `${text.slice(0, Math.ceil(limit * 0.6)).join(' ')} [...] ${text.slice(-Math.floor(limit * 0.4)).join(' ')}`;
};

/** The request body for tool:ask-a-model (pure). */
export function askBody(config, segments, measures) {
  const { job, vocabulary, max_tokens: maxTokens = 2000, excerpt_words: excerptWords = 400, question } = config;
  return { job, max_tokens: maxTokens, temperature: 0, messages: [
    { role: 'system', content: `${question ?? 'Say what kind of recording this is, from its words and measures.'} Answer with one JSON object {"content_kind": WORD} where WORD is exactly one of: ${vocabulary.join(', ')}.` },
    { role: 'user', content: `Measures: ${JSON.stringify(measures)}\nWords (a long recording shows its start and end):\n${wordsOf(segments, excerptWords)}` }] };
}

/** The kind in a tool:ask-a-model answer, or null (pure): a reply with no JSON object, or a word outside the vocabulary, is no kind. */
export function kindOfAnswer(answer, vocabulary) {
  const content = answer?.result?.choices?.[0]?.message?.content;
  if (answer?.error || typeof content !== 'string') return null;
  const object = /\{[^{}]*\}/.exec(content)?.[0];
  if (!object) return null;
  try { const word = JSON.parse(object).content_kind; return vocabulary.includes(word) ? word : null; } catch { return null; }
}

/** Judge one recording: its measures always, its kind when the model answers inside the vocabulary. `ask` is (body, requestKey) -> answer. */
export async function contentKindOf(config, segments, { ask, seconds, requestKey } = {}) {
  if (!config?.job || !Array.isArray(config.vocabulary) || !config.vocabulary.length || !config.made_by) throw new Error('content_kind needs job, vocabulary and made_by.');
  const measures = measuresOf(segments, { seconds });
  if (!segments.length) return { content_kind: null, measures, reason: 'no words' };
  let kind = null, reason = null;
  try { kind = kindOfAnswer(await ask(askBody(config, segments, measures), requestKey), config.vocabulary); if (!kind) reason = 'no kind inside the vocabulary came back'; }
  catch (error) { reason = String(error?.message ?? error).slice(0, 200); }
  return { content_kind: kind, measures, ...(reason ? { reason } : {}) };
}

/** The statement that writes the judgment onto the recording's things row (pure). Writes nothing when no kind came. */
export function contentKindStatement(job, result, madeBy) {
  if (!result?.content_kind) return null;
  const facts = { content_kind: result.content_kind, content_kind_measures: result.measures, content_kind_made_by: madeBy, content_kind_at: new Date().toISOString() };
  return { sql: "update things set facts = facts || $2::jsonb, changed_at = now() where identity = $1 and kind in ('footage', 'render', 'recording')", params: [job.identity, JSON.stringify(facts)] };
}

/** The through-the-engine asker: the engine command's run-a-tool for tool:ask-a-model, with the body on stdin (never a model called directly). */
export const askThroughTheEngine = ({ cli, computer, run }) => async (body, requestKey) => {
  const child = run(cli, ['run-a-tool', 'tool:ask-a-model', '-', ...(requestKey ? ['--request-key', requestKey] : []), ...(computer ? ['--pin', computer] : [])], { maxBuffer: 1 << 24, timeout: 180000 });
  child.child.stdin.on('error', () => {});
  child.child.stdin.end(JSON.stringify(body));
  const { stdout } = await child;
  return JSON.parse(stdout.slice(stdout.indexOf('{')));
};
