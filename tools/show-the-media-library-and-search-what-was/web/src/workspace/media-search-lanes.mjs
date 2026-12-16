// src/workspace/media-search-lanes.mjs
//
// PURPOSE
//   One search answer from the places Media searches (what the pictures show, what is said in kept transcripts, the
//   file's own name), as old trillion's one search gave it (src/workspace/media-screen.tsx@48caeaa747 :220-227: each
//   card is a moment with the words and the places that found it). Each file is one result; every place that found it is
//   named on it, its moments are the moments each place found, and it ranks by its best place.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A place that could not be searched is named in `unavailable` with its reason; the others still answer. A search is
//      failed only when every place failed.
//   2. A file found by its words or its name ranks before one found only by a picture's likeness: words and names are
//      exact matches (score 1), a picture's score is its likeness (below 1).
//   3. Nothing is invented: a moment without a measured second is `timed: false` and starts at 0.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

/**
 * @param {string} question
 * @param {{ place: { id: string, label: string }, source: { id: string, label: string }, found?: object[], error?: unknown }[]} lanes
 */
export function answerFromLanes(question, lanes) {
  const failed = lanes.filter(lane => lane.error !== undefined);
  if (lanes.length && failed.length === lanes.length) throw failed[0].error;
  const byFile = new Map();
  for (const lane of lanes) {
    for (const result of lane.found ?? []) {
      const kept = byFile.get(result.identity);
      if (!kept) { byFile.set(result.identity, { ...result, found_in: [...result.found_in], places: [...result.places], moments: [...result.moments] }); continue; }
      for (const place of result.found_in) if (!kept.found_in.includes(place)) kept.found_in.push(place);
      kept.places.push(...result.places);
      kept.moments.push(...result.moments);
      if (result.score > kept.score) Object.assign(kept, { score: result.score, start: result.start, end: result.end, timed: result.timed, said: result.said ?? kept.said });
      else kept.said ??= result.said;
    }
  }
  const results = [...byFile.values()].sort((left, right) => right.score - left.score);
  const sources = [...new Map(lanes.map(lane => [lane.source.id, lane.source])).values()];
  return {
    question, places: lanes.map(lane => lane.place), sources, results,
    unavailable: failed.map(lane => ({ lane: lane.place.id, place: lane.place.id, source: lane.source.id, reason: String(lane.error?.message ?? lane.error ?? '') })),
    pending: [],
  };
}
