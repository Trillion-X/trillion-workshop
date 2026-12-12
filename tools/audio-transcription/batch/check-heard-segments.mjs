// Keep the model's actual words and timings. An empty or incomplete result is not proof of silence,
// and must never authorize replacing a recording's earlier transcript or marking its job done.
const span = (start, end, positive = false) => Number.isFinite(start) && Number.isFinite(end)
  && start >= 0 && (positive ? end > start : end >= start);

export function checkHeardSegments(heard, requireWords = false) {
  if (!Array.isArray(heard?.segments) || (Object.hasOwn(heard, 'heard_whole') && heard.heard_whole !== true) || heard.range != null) {
    throw new Error('Incomplete hearing result; existing transcript left unchanged.');
  }
  // The batch's hearing road returns the measured decoded audio duration even when it omits heard_whole.
  // Missing coverage metadata is not authority to replace a prior transcript.
  if (!Number.isFinite(heard.duration) || heard.duration <= 0) {
    throw new Error('Invalid measured hearing duration; existing transcript left unchanged.');
  }
  const segments = [];
  for (const segment of heard.segments) {
    if (typeof segment?.text !== 'string') throw new Error('Invalid hearing segment text; existing transcript left unchanged.');
    const text = segment.text.trim();
    if (!text) {
      // Blank segment text must not conceal measured lexical words or malformed word data.
      if (segment.words != null && (!Array.isArray(segment.words) || segment.words.some(word => {
        const raw = word?.word ?? word?.text;
        return typeof raw !== 'string' || raw.trim() !== '';
      }))) {
        throw new Error('Blank hearing segment contains unaccounted word data; existing transcript left unchanged.');
      }
      continue;
    }
    if (!span(segment.start, segment.end, true)) throw new Error('Invalid hearing segment timing; existing transcript left unchanged.');
    if (segment.end > heard.duration) throw new Error('Hearing segment exceeds measured hearing duration; existing transcript left unchanged.');
    if (segment.words != null && !Array.isArray(segment.words)) throw new Error('Invalid hearing word array; existing transcript left unchanged.');
    const words = [];
    for (const word of segment.words ?? []) {
      const raw = word?.word ?? word?.text;
      if (typeof raw !== 'string') throw new Error('Invalid hearing word text; existing transcript left unchanged.');
      const text = raw.trim();
      if (!text) continue;
      if (!span(word.start, word.end)) throw new Error('Invalid hearing word timing; existing transcript left unchanged.');
      if (word.start < segment.start || word.end > segment.end) throw new Error('Hearing word timing outside its segment; existing transcript left unchanged.');
      words.push({ text, start: word.start, end: word.end, probability: word.probability ?? null,
        ...(word.type === 'filler' ? { filler: true } : {}), ...(word.bounded ? { bounded: true } : {}) });
    }
    if (requireWords && !words.length) throw new Error('Hearing supplied no timed words for a spoken segment; existing transcript left unchanged.');
    // The hearing road builds segment text from its own word and filler tokens, joined by spaces.
    // When the owner requires word timing, do not keep text that its measured words do not account for.
    if (requireWords && words.map(w => w.text).join(' ').replace(/\s+/g, ' ') !== text.replace(/\s+/g, ' ')) {
      throw new Error('Hearing timed words do not account for segment text; existing transcript left unchanged.');
    }
    segments.push({ start: segment.start, end: segment.end, text, words });
  }
  if (!segments.length) throw new Error('Hearing returned no spoken segments; silence is not established; existing transcript left unchanged.');
  return segments;
}
