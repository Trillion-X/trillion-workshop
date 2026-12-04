// The shared word judge is the one owner of regex semantics, source applicability and held findings.
// This adapter reads only the supplied rows and recording spans. It does not grant an exception,
// authenticate a recording, or trust an origin label written on a unit by its caller.
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { check } from '../../check-against-a-persons-rules-and-verdicts/do-work/rules-and-verdicts.mjs';
import { withSpokenOrigins } from '../../check-against-a-persons-rules-and-verdicts/do-work/spoken-origins.mjs';

export function checkWordLaws(given) {
  const rules = given.rules.map(rule => {
    const pattern = String(rule.pattern).replaceAll('\\m', '\\b').replaceAll('\\M', '\\b');
    let flags = rule.flags ?? 'i';
    // PostgreSQL rows can contain Unicode property escapes; their semantic equivalent needs Unicode mode.
    if (/\\[pP]\{/.test(pattern) && !/[uv]/.test(flags)) flags += 'u';
    return { ...rule, pattern, flags };
  });
  const spans = given.spans ?? [];
  if (!Array.isArray(spans)) throw new TypeError('spoken_spans is a list of cited recording spans.');
  for (const span of spans) {
    if (!span || typeof span.clip !== 'string' || !span.clip.trim() || typeof span.text !== 'string' || !span.text.trim()
        || !Number.isFinite(span.from) || !Number.isFinite(span.to) || span.from < 0 || span.to <= span.from
        || typeof span.speaker_verified !== 'boolean') {
      throw new TypeError('Each recording span needs clip, from, to, text and an explicit speaker_verified boolean.');
    }
  }
  if (spans.length && (!given.fold || typeof given.fold !== 'object' || Array.isArray(given.fold))) {
    throw new TypeError('Recording provenance needs the owner-declared spoken_fold.');
  }
  const units = given.lines.map(line => ({ kind: line.kind, text: line.text, where: line.id }));
  // With no spans the empty fold proves nothing: every unit is added words. Supplied origin claims are never read.
  const sourced = withSpokenOrigins(units, spans, { fold: given.fold ?? {}, ...(given.origins ? { origins: given.origins } : {}) });
  const checked = check(sourced, rules);
  const failures = [], held = [];
  for (const result of checked.results) {
    for (const finding of result.breaks) failures.push({ where: result.where, rule: finding.rule,
      says: finding.says, match: finding.found ?? '', text: result.text });
    for (const finding of result.uncertain) held.push({ where: result.where, rule: finding.rule,
      says: finding.says, match: finding.found ?? '', text: result.text, advisory: finding.advisory === true });
  }
  return { failures, held, origins: sourced.map(unit => ({ where: unit.where, ...unit.facts })),
    results: checked.results.map(({ where, verdict, applicable_rule_ids, qualification, advisory }) =>
      ({ where, verdict, applicable_rule_ids, qualification, advisory })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(checkWordLaws(JSON.parse((await text(process.stdin)) || '{}'))));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
