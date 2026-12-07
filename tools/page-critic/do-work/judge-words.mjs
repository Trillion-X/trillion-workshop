// tools/page-critic/do-work/judge-words.mjs
//
// Purpose
//   The one home of how a grade_rule's measured comparison decides, and of the values a line of words carries on its
//   own. Two callers use it: the rendered-page judge (on-this-computer/ask-the-design-judges.mjs), which reads lines off
//   a page in a browser, and any writer of page words, which calls judgeWords before it accepts the words, so words that
//   break a rule are never saved, for any site. Both decide by the same comparisons, so a rule cannot pass at write time
//   and fail on the page for the same words.
//
//   import { judgeWords } from '.../tools/page-critic/do-work/judge-words.mjs';
//   judgeWords({ lines: ['The result: a serve that lands.', { text, before, tag?, inside? }], rubrics: [grade_rule facts with id], given?: { name: value } })
//   -> { said, findings: [{ rubric, line, state, says }], verdicts, calibration, refused, needs_the_page, needs_a_model, elapsed_ms }
//
// Non-negotiable invariants
//   1. Only a measured text-lines rule (fails_when) is decided here, and only by the comparisons that name nothing but
//      values a line's words give on their own (WORD_VALUES). A rule whose every any-of group names a layout value
//      (next_to_heading, clipped, tag) is listed under needs_the_page; a rule that also has a group of word values alone
//      fails here when that group holds (a failing group fails the rule whatever the layout) and is otherwise listed
//      under needs_the_page for its layout groups. A rule that asks a model is listed under needs_a_model. None is a pass.
//   1a. A line is judged by a rule only where the page would show it to that rule: a line a writer marks as a heading
//      (tag inside reads.headings) is left out of a rule with include_headings false, a line inside a skipped element
//      (inside, e.g. ['blockquote']) out of a rule whose skip_inside names it, and a line whose tag is in skip_tags out.
//   2. A measured rule is trusted only when its comparison gets every one of its known cases right; otherwise it is
//      listed under refused and decides nothing.
//   3. lineValues is self-contained (no closure, no import): the rendered-page judge sends its source into the page,
//      so the browser and this module compute a line's values with the same code.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

// A measured rule is decided by numbers, never a model: fails_when is a list of comparisons that must all hold, each
// { value, op, than } (a literal) or { value, op, than_value } (another reading value), or a list of such lists of
// which any one holding fails. matches tests a reading's text against a regular expression (than, with flags,
// default case-insensitive). A size comparison (lt, gt, le, ge) holds only between two numbers, so a value the page
// did not give (null: no line under a button) never fails a rule by JavaScript's null-as-zero. contains_any_of and
// contains_none_of test whether an item of the list b is in the text a as whole words, case-insensitive.
const numbers = (a, b) => typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b);
const escaped = word => String(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const containsWord = (text, word) => new RegExp(`(^|[^\\p{L}\\p{N}])${escaped(word)}($|[^\\p{L}\\p{N}])`, 'iu').test(text);
export const OPS = {
  lt: (a, b) => numbers(a, b) && a < b, gt: (a, b) => numbers(a, b) && a > b,
  le: (a, b) => numbers(a, b) && a <= b, ge: (a, b) => numbers(a, b) && a >= b,
  eq: (a, b) => a === b, ne: (a, b) => a !== b,
  in: (a, b) => Array.isArray(b) && b.includes(a),
  not_in: (a, b) => Array.isArray(b) && !b.includes(a),
  matches: (a, b, flags) => typeof a === 'string' && new RegExp(b, flags ?? 'iu').test(a),
  contains_any_of: (a, b) => typeof a === 'string' && Array.isArray(b) && b.some(word => containsWord(a, word)),
  contains_none_of: (a, b) => typeof a === 'string' && Array.isArray(b) && !b.some(word => containsWord(a, word)),
  contains_all_of: (a, b) => typeof a === 'string' && Array.isArray(b) && b.length > 0 && b.every(word => containsWord(a, word)),
  lacks_some_of: (a, b) => typeof a === 'string' && Array.isArray(b) && b.some(word => !containsWord(a, word)),
};

// Values a rule is given by its caller rather than read off the page (rule.given names each, like the buyer's words a
// workflow reads from the pursuit's store). A given value with derive 'content-words-and-pairs' is a set of phrases
// (strings, { words } objects, lists of them, or an object whose values hold them under phrases) turned into every
// content word (min_letters or more, lower case, the rule's common_words out) and every two-word run of those words.
// A given value with derive 'synonym-pattern' is a map of a word to the synonyms that must not stand beside it
// ({ power: ['pace', 'speed'] }), turned into one regular expression that matches a line naming a word and one of its
// synonyms, in either order, as whole words (matches it with the matches comparison).
// A given value the rule marks optional (spec.optional) that the caller did not hand in makes the rule not applicable to
// that caller (the owner keeps no such words), never a pass and never a refusal; any other missing value refuses the rule.
// Answers { values }, { missing: [names the caller did not hand in] } or { not_applicable: [optional names not handed in] }.
const phraseWords = phrases => {
  if (typeof phrases === 'string') return [phrases];
  if (Array.isArray(phrases)) return phrases.flatMap(phraseWords);
  if (phrases && typeof phrases === 'object') {
    if (typeof phrases.words === 'string') return [phrases.words];
    return Object.values(phrases).flatMap(one => phraseWords(one?.phrases ?? one));
  }
  return [];
};
// A reader's whole answer may be handed in ({ complete, slots }, as a reader of the buyer's words by slot answers, or that
// answer under output or value): an answer that says it is not complete gives no words, so every claim fails and the page
// goes back to research.
const answerOf = given => {
  for (let at = given, depth = 0; at && typeof at === 'object' && !Array.isArray(at) && depth < 3; at = at.output ?? at.value, depth += 1) {
    if (Object.hasOwn(at, 'slots')) return at.complete === false ? [] : at.slots;
  }
  return given;
};
export function contentWordsAndPairs(phrases, { common_words: common = [], min_letters: least = 3 } = {}) {
  const skip = new Set(common.map(word => String(word).toLowerCase()));
  const found = new Set();
  for (const phrase of phraseWords(answerOf(phrases))) {
    const words = phrase.toLowerCase().split(/[^\p{L}\p{N}']+/u).map(word => word.replace(/^'+|'+$/g, '')).filter(word => word.length >= least && !skip.has(word));
    for (const [index, word] of words.entries()) { found.add(word); if (index) found.add(`${words[index - 1]} ${word}`); }
  }
  return [...found];
}
export function synonymPattern(synonyms) {
  const pairs = Object.entries(synonyms ?? {}).flatMap(([word, others]) => (others ?? []).map(other => [escaped(word), escaped(other)]));
  if (!pairs.length) return '(?!)';
  const edge = '(?:^|[^\\p{L}\\p{N}])', end = '(?:$|[^\\p{L}\\p{N}])';
  return pairs.map(([word, other]) => `${edge}${word}${end}.*${edge}${other}${end}|${edge}${other}${end}.*${edge}${word}${end}`).join('|');
}
export function givenValues(rule, given = {}) {
  const values = {}, missing = [], optional = [];
  for (const [name, spec] of Object.entries(rule.given ?? {})) {
    if (given?.[name] === undefined || given?.[name] === null) { (spec?.optional ? optional : missing).push(name); continue; }
    values[name] = spec?.derive === 'content-words-and-pairs' ? contentWordsAndPairs(given[name], spec)
      : spec?.derive === 'lower-case-words' ? phraseWords(given[name]).map(word => word.toLowerCase())
      : spec?.derive === 'synonym-pattern' ? synonymPattern(given[name])
      : given[name];
  }
  return missing.length ? { missing } : optional.length ? { not_applicable: optional } : { values };
}
const groupsOf = rule => (Array.isArray(rule.fails_when[0]) ? rule.fails_when : [rule.fails_when]);

export function measuredFails(rule, values) {
  return groupsOf(rule).some(group => group.every(({ value, op, than, than_value: thanValue, flags }) => {
    if (!OPS[op]) throw new Error(`fails_when op must be one of ${Object.keys(OPS).join(', ')}`);
    return OPS[op](values[value], thanValue === undefined ? than : values[thanValue], flags);
  }));
}

// A measured rule is trusted only when its comparison gives every one of its known cases ({ values, expect: fails? }) right.
export function measuredCalibration(rule) {
  const cases = Array.isArray(rule.calibration) ? rule.calibration : [];
  if (!cases.length) return { passed: false, why: `rule ${rule.id} has no known cases` };
  if (!cases.some(one => one.expect) || !cases.some(one => !one.expect)) return { passed: false, why: `rule ${rule.id} needs known cases that fail and cases that pass` };
  // A comparison this file cannot make (an op it does not know) is a rule refused, never a run that stops for every rule.
  let wrong;
  try { wrong = cases.filter(one => measuredFails(rule, one.values) !== one.expect); } catch (error) { return { passed: false, why: `rule ${rule.id}: ${error.message}` }; }
  return { passed: !wrong.length, correct: cases.length - wrong.length, of: cases.length, why: wrong.length ? `rule ${rule.id} got ${wrong.length} of ${cases.length} known cases wrong` : null };
}

// The values a line of words carries on its own, whatever page it is shown on. Self-contained: see invariant 3.
// capitals: every letter is a capital (a line of two or more words written all in capitals).
export function lineValues(text, joiningWords) {
  const words = String(text).trim().replace(/\s+/g, ' ');
  const count = words ? words.split(' ').length : 0;
  return {
    text: words,
    words: count,
    sentence: /[.!?]["'”)]?$/.test(words) && count >= 4,
    capitals: words === words.toUpperCase() && /[A-Z]/.test(words) && count > 1,
    ends_with_ellipsis: /(…|\.\.\.)$/.test(words),
    opens_with_joining_word: joiningWords.length > 0 && new RegExp(`^(${joiningWords.join('|')})\\b`, 'i').test(words),
  };
}

// The values judgeWords can give: lineValues' own, plus the words shown before the line when the writer knows them.
export const WORD_VALUES = new Set(['text', 'words', 'sentence', 'capitals', 'ends_with_ellipsis', 'opens_with_joining_word', 'before']);

const namedIn = group => group.flatMap(({ value, than_value: thanValue }) => (thanValue === undefined ? [value] : [value, thanValue]));
// A value the caller hands in (rule.given) is known at write time as much as on the page.
const knownWithoutThePage = (rubric, value) => WORD_VALUES.has(value) || Object.hasOwn(rubric.given ?? {}, value);
// A value the words alone cannot give is said as not read, so a refusal never shows a bare {placeholder}.
const fill = (template, values) => String(template).replace(/\{(\w+)\}/g, (whole, name) => (values[name] === undefined ? 'not read from the words alone' : String(values[name])));
const headingTags = reads => String(reads.headings ?? '').split(',').map(tag => tag.trim().toLowerCase()).filter(Boolean);
// Whether the page would show this line to this rule (invariant 1a).
const shownTo = (reads, line) => !(
  (reads.include_headings === false && line.tag && headingTags(reads).includes(line.tag))
  || (line.tag && (reads.skip_tags ?? []).includes(line.tag))
  || (line.inside ?? []).some(place => (reads.skip_inside ?? []).includes(place)));

export function judgeWords({ lines, rubrics, given }) {
  const started = performance.now();
  if (!Array.isArray(lines)) throw new Error('lines is required: the words to judge, each a string or { text, before }');
  if (!Array.isArray(rubrics)) throw new Error('rubrics is required: the grade_rule rows (their facts, with id)');
  const report = { findings: [], verdicts: [], calibration: [], refused: [], not_applicable: [], needs_the_page: [], needs_a_model: [] };
  for (const rubric of rubrics) {
    // A rule given values by its caller (rule.given) that the caller did not hand in decides nothing: it is refused, never a pass.
    const handed = givenValues(rubric, given);
    if (handed.missing) { report.refused.push({ rubric: rubric.id, why: `the caller did not hand in ${handed.missing.join(', ')} (rule.given)` }); continue; }
    if (handed.not_applicable) { report.not_applicable.push({ rubric: rubric.id, why: `the owner keeps no ${handed.not_applicable.join(', ')}` }); continue; }
    if (rubric.reads?.kind !== 'text-lines') { report.needs_the_page.push({ rubric: rubric.id, why: `reads.kind ${rubric.reads?.kind} is read off a rendered page` }); continue; }
    if (!Array.isArray(rubric.fails_when)) { report.needs_a_model.push({ rubric: rubric.id, why: 'the rule asks a model' }); continue; }
    const groups = groupsOf(rubric);
    const wordGroups = groups.filter(group => namedIn(group).every(value => knownWithoutThePage(rubric, value)));
    const layout = [...new Set(groups.flatMap(namedIn).filter(value => !knownWithoutThePage(rubric, value)))];
    if (layout.length) report.needs_the_page.push({ rubric: rubric.id, why: `the comparison names ${layout.join(', ')}, which only the rendered page gives${wordGroups.length ? '; its groups of word values alone are decided here' : ''}` });
    if (!wordGroups.length) continue;
    const score = measuredCalibration(rubric);
    report.calibration.push({ rubric: rubric.id, decided_by: 'measured', ...score });
    if (!score.passed) { report.refused.push({ rubric: rubric.id, why: score.why }); continue; }
    const decided = { ...rubric, fails_when: wordGroups };
    for (const [index, line] of lines.entries()) {
      const shown = typeof line === 'string' ? { text: line } : line;
      if (!shownTo(rubric.reads, shown)) continue;
      const values = { ...handed.values, ...lineValues(shown.text ?? '', rubric.reads.joining_words ?? []), before: shown.before ?? '' };
      if (!values.words || values.words > (rubric.reads.most_words ?? Infinity)) continue;
      const accepted = !measuredFails(decided, values);
      const row = { rubric: rubric.id, line: index, state: fill(rubric.state, values), decided_by: 'measured', accepted };
      report.verdicts.push(row);
      if (!accepted) report.findings.push({ ...row, says: fill(rubric.says, values) });
    }
  }
  report.elapsed_ms = Math.round(performance.now() - started);
  report.said = report.findings.length
    ? `${report.findings.length} finding(s) in ${lines.length} line(s); ${report.refused.length} rule(s) refused, ${report.needs_the_page.length} need the rendered page, ${report.needs_a_model.length} need a model.`
    : `No finding in ${lines.length} line(s); ${report.refused.length} rule(s) refused, ${report.needs_the_page.length} need the rendered page, ${report.needs_a_model.length} need a model.`;
  return report;
}
