// The shared word judge is the one owner of regex semantics, source applicability and held findings.
// This adapter reads only the supplied rows and recording spans. It does not grant an exception,
// authenticate a recording, or trust an origin label written on a unit by its caller.
import { text } from 'node:stream/consumers';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { check } from '../../check-against-a-persons-rules-and-verdicts/do-work/rules-and-verdicts.mjs';
import { withSpokenOrigins } from '../../check-against-a-persons-rules-and-verdicts/do-work/spoken-origins.mjs';

// Stored patterns use both JavaScript Unicode escapes and PostgreSQL bracket classes.
// Convert the supported class atoms, not a substring in a particular rule. Non-ASCII
// PostgreSQL classes are locale-dependent: these case classes follow the owner's
// C.UTF-8 locale (including titlecase characters in both upper and lower). Other
// locale-dependent classes are refused rather than silently read as literal letters.
const POSIX_CLASSES = {
  upper: '[\\p{Uppercase}\\p{Lt}]', lower: '[\\p{Lowercase}\\p{Lt}]',
  digit: '[0-9]', xdigit: '[0-9A-Fa-f]', ascii: '[\\x00-\\x7f]',
};
// PostgreSQL's case-insensitive upper/lower classes become alpha. In C.UTF-8
// alpha also includes the non-ASCII decimal digits; ASCII digits remain digit.
const CASELESS_POSIX_ALPHA = '(?:\\p{Alphabetic}|(?![0-9])\\p{Nd})';

export function wordLawPattern(source, flags = 'i') {
  const input = String(source);
  let output = '';
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char === '\\') {
      const next = input[++i];
      if (next === undefined) { output += '\\'; break; }
      output += next === 'm' || next === 'M' ? '\\b' : '\\' + next;
      continue;
    }
    if (char !== '[') { output += char; continue; }
    const start = i;
    const negated = input[i + 1] === '^';
    let at = i + (negated ? 2 : 1), literals = '', first = true;
    const atoms = [];
    for (; at < input.length; at++) {
      const current = input[at];
      if (current === '\\') { literals += current + (input[++at] ?? ''); first = false; continue; }
      if (current === ']' && !first) break;
      if (current === '[' && input[at + 1] === ':') {
        const end = input.indexOf(':]', at + 2);
        const name = end === -1 ? '' : input.slice(at + 2, end);
        if (!Object.hasOwn(POSIX_CLASSES, name)) throw new TypeError(`Unsupported PostgreSQL character class: ${name || input.slice(at)}.`);
        if ((!first && input[at - 1] === '-' && at - 1 > start + (negated ? 2 : 1))
            || (input[end + 2] === '-' && input[end + 3] !== ']')) {
          throw new TypeError('A PostgreSQL character class cannot be an endpoint of a range.');
        }
        atoms.push(flags.includes('i') && ['upper', 'lower'].includes(name) ? CASELESS_POSIX_ALPHA : POSIX_CLASSES[name]);
        at = end + 1;
      } else if (current === '[' && ['.', '='].includes(input[at + 1])) {
        throw new TypeError('PostgreSQL collating elements and equivalence classes need an explicit supported pattern.');
      } else literals += ['[', ']'].includes(current) ? '\\' + current : current;
      first = false;
    }
    if (at >= input.length) throw new TypeError('Unterminated character class in word rule.');
    if (!atoms.length) output += input.slice(start, at + 1);
    else {
      if (literals) atoms.unshift('[' + literals + ']');
      const union = '(?:' + atoms.join('|') + ')';
      output += negated ? '(?!' + union + ')[\\s\\S]' : union;
    }
    i = at;
  }
  return output;
}

export function checkWordLaws(given) {
  const rules = given.rules.map(rule => {
    let flags = rule.flags ?? 'i';
    const pattern = wordLawPattern(rule.pattern, flags);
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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(checkWordLaws(JSON.parse((await text(process.stdin)) || '{}'))));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
