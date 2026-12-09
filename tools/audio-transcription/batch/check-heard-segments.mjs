// Keep the model's actual words and timings. An empty or incomplete result is not proof of silence,
// and must never authorize replacing a recording's earlier transcript or marking its job done.
const span = (start, end, positive = false) => Number.isFinite(start) && Number.isFinite(end)
  && start >= 0 && (positive ? end > start : end >= start);

export function checkHeardSegments(heard, requireWords = false) {
  if (heard?.heard_whole === false || !Array.isArray(heard?.segments)) {
    throw new Error('Incomplete hearing result; existing transcript left unchanged.');
  }
  const segments = [];
  for (const segment of heard.segments) {
    if (typeof segment?.text !== 'string') throw new Error('Invalid hearing segment text; existing transcript left unchanged.');
    const text = segment.text.trim();
    if (!text) continue;
    if (!span(segment.start, segment.end, true)) throw new Error('Invalid hearing segment timing; existing transcript left unchanged.');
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
    segments.push({ start: segment.start, end: segment.end, text, words });
  }
  if (!segments.length) throw new Error('Hearing returned no spoken segments; silence is not established; existing transcript left unchanged.');
  return segments;
}
