// tools/page-critic/do-work/gate-page-words.mjs: the one gate page words pass before they are saved. Judged with real
// grade_rule rows (test/grade-rules-read-2026-12-03.json): words that break a measured rule are refused with the rule's
// says and nothing is written; kept words are written by one statement; layout and model rules are left for the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gatePageWords, keepPageWords, pageLines, siteRules } from '../do-work/gate-page-words.mjs';
import { judgeWords } from '../do-work/judge-words.mjs';

const { rows } = JSON.parse(readFileSync(new URL('./grade-rules-read-2026-12-03.json', import.meta.url), 'utf8'));
const RUBRICS = rows.map(({ id, facts }) => ({ ...facts, id }));
const refusedBy = report => report.findings.map(finding => finding.rubric.replace('grade_rule:', ''));

test('each class seen on a live page is refused before it is saved', () => {
  const cases = {
    'Included: Storage for your files.': 'page-copy-voice-colon-reveal',
    'Two 1-hour calls a month with Dana.': 'page-copy-voice-first-person-i-never-my-name',
    'The engine runs every step — then it stops.': 'page-copy-voice-em-dash',
    'and the same AIs on your phone': 'page-copy-cut-off',
    'You get it with the membership, along with…': 'page-copy-cut-off',
    'Read it at https://school.example/docs today.': 'page-copy-voice-no-bare-urls',
  };
  for (const [words, rule] of Object.entries(cases)) {
    const report = gatePageWords({ rubrics: RUBRICS, values: { body: words } });
    assert.equal(report.kept, false, words);
    assert.deepEqual(refusedBy(report), [rule], words);
    assert.match(report.says[0], /^".+"/);
    assert.doesNotMatch(report.says[0], /\{\w+\}/, 'a refusal never shows a bare placeholder');
  }
});

test('kept words pass, and rules that need the rendered page or a model are left for it, never passed', () => {
  const report = gatePageWords({ rubrics: RUBRICS, values: { title: 'Keep every file in one place', body: 'I keep every file you give me, and you find any of them in a second.' } });
  assert.equal(report.kept, true);
  assert.deepEqual(report.says, []);
  const left = report.left_for_the_page.map(rule => rule.rubric.replace('grade_rule:', ''));
  for (const rule of ['page-subhead-over-25-words', 'page-control-too-small-to-press', 'page-copy-flat-status-report', 'page-copy-label-line', 'page-copy-cut-off']) assert.ok(left.includes(rule), rule);
  assert.ok(report.decided_by.includes('grade_rule:page-copy-voice-em-dash'));
});

test('a rule given values its writer did not hand in is left for the page, never passed and never a refusal of every write', () => {
  const claim = { id: 'grade_rule:claim-uses-buyer-words', reads: { kind: 'text-lines', include_headings: true }, state: '{text}', says: '"{text}" uses none of the buyer words',
    given: { buyer_words: { derive: 'lower-case-words' } },
    fails_when: [{ value: 'text', op: 'contains_none_of', than_value: 'buyer_words' }],
    calibration: [{ values: { text: 'Unlock elastic recoil', buyer_words: ['power', 'forehand'] }, expect: true }, { values: { text: 'More power in your forehand', buyer_words: ['power', 'forehand'] }, expect: false }] };
  const rubrics = [...RUBRICS, claim];
  const unhanded = gatePageWords({ rubrics, values: { body: 'Unlock elastic recoil.' } });
  assert.equal(unhanded.kept, true);
  assert.deepEqual(unhanded.refused, []);
  assert.deepEqual(unhanded.left_for_the_page.filter(rule => rule.rubric === claim.id), [{ rubric: claim.id, needs: 'given buyer_words' }]);
  assert.ok(!unhanded.decided_by.includes(claim.id));
  const handed = gatePageWords({ rubrics, values: { body: 'Unlock elastic recoil.' }, given: { buyer_words: ['power', 'forehand'] } });
  assert.equal(handed.kept, false);
  assert.deepEqual(refusedBy(handed), ['claim-uses-buyer-words']);
  assert.ok(gatePageWords({ rubrics, values: { body: 'More power in your forehand.' }, given: { buyer_words: ['Power', 'forehand'] } }).kept, 'given words are lower-cased as the rule derives them');
});

test('a rule whose known cases its comparison misses refuses every write: the gate cannot vouch for the words', () => {
  const broken = { ...RUBRICS.find(rule => rule.id.endsWith('em-dash')), calibration: [{ values: { text: 'a — b' }, expect: false }, { values: { text: 'a b' }, expect: true }] };
  const report = gatePageWords({ rubrics: [broken], values: { body: 'I keep every file you give me.' } });
  assert.equal(report.kept, false);
  assert.match(report.says[0], /cannot judge words until its known cases pass/);
});

test('a rule decides its groups of word values alone; its layout groups stay for the page', () => {
  const label = RUBRICS.find(rule => rule.id.endsWith('label-line'));
  const report = judgeWords({ lines: ['THE CATALOG', 'The catalog holds every workflow I run.'], rubrics: [label] });
  assert.deepEqual(report.findings.map(finding => finding.line), [0]);
  assert.match(report.needs_the_page[0].why, /next_to_heading.*decided here/);
});

test('markdown and JSON values become the lines a page shows, each with the words before it', () => {
  const lines = pageLines({
    body_markdown: '# A serve that lands\n\nThe toss decides\nwhere it lands.\n\n- Toss high\n- Hit up\n\n> He said: hit it — hard.\n\n![a picture](/x.jpg)\n\nRead [the guide](https://x.com/guide).',
    sections: [{ heading: 'THE TOSS', paragraphs: [{ text: 'Toss it once.' }, { items: ['and then hit'] }, { quote: 'Dana told me so.' }] }],
    canonical: 'https://school.example/articles/serve',
    order: 3,
  });
  assert.deepEqual(lines.map(({ text, tag, inside }) => [text, tag ?? null, inside ?? []]), [
    ['A serve that lands', 'h1', []], ['The toss decides where it lands.', null, []], ['Toss high', 'li', []], ['Hit up', 'li', []],
    ['He said: hit it — hard.', null, ['blockquote']], ['Read the guide.', null, []],
    ['THE TOSS', 'h2', []], ['Toss it once.', null, []], ['and then hit', 'li', []], ['Dana told me so.', null, ['blockquote']],
  ]);
  assert.equal(lines[1].before, 'A serve that lands');
});

test('a line is judged only where the page would show it to the rule: quotes, headings and skipped tags', () => {
  const report = gatePageWords({ rubrics: RUBRICS, values: { body_markdown: '> Dana changed my serve — in a week.\n\n## and the toss' } });
  assert.equal(report.kept, true, report.says.join('\n'));
  const inList = gatePageWords({ rubrics: RUBRICS, values: { sections: [{ paragraphs: [{ items: ['and then hit'] }] }] } });
  assert.deepEqual(refusedBy(inList), ['page-copy-cut-off']);
});

// A stand-in for tool:run-sql-in-my-database's call: the site row, the owner's rule rows, and the one write.
const askFor = ({ site = { site_database: 'school_for_who_uses_it', grade_rules_databases: ['owner_for_who_runs_it'] } } = {}) => {
  const asked = [];
  const ask = async request => {
    asked.push(request);
    if (/FROM public.site_page_sets/.test(request.sql)) { assert.equal(request.database, 'accounts_for_who_runs_it'); return { rows: site ? [site] : [] }; }
    if (/FROM things/.test(request.sql)) return { rows };
    if (/^INSERT/.test(request.sql)) return { rows: [{ slug: request.params[0] }] };
    throw new Error(`unexpected ${request.sql}`);
  };
  return { ask, asked };
};

test('keepPageWords writes kept words with one statement into the site\'s own database', async () => {
  const { ask, asked } = askFor();
  const answer = await keepPageWords({ store: 'accounts_for_who_runs_it', site: 'school.example', table: 'articles', key: { slug: 'serve' }, values: { title: 'A serve that lands', body_markdown: 'I toss it once and hit up.', sections: [{ heading: 'The toss', paragraphs: [{ text: 'Toss it once.' }] }] } }, ask);
  assert.equal(answer.kept, true);
  assert.deepEqual(answer.wrote, { slug: 'serve' });
  const write = asked.at(-1);
  assert.equal(write.database, 'school_for_who_uses_it');
  assert.equal(write.sql, 'INSERT INTO "articles" ("slug", "title", "body_markdown", "sections") VALUES ($1, $2, $3, $4) ON CONFLICT ("slug") DO UPDATE SET "title" = EXCLUDED."title", "body_markdown" = EXCLUDED."body_markdown", "sections" = EXCLUDED."sections" RETURNING "slug"');
  assert.equal(typeof write.params[3], 'string');
  assert.equal(asked[1].database, 'owner_for_who_runs_it');
});

test('keepPageWords refuses words that break a rule and writes nothing', async () => {
  const { ask, asked } = askFor();
  const answer = await keepPageWords({ store: 'accounts_for_who_runs_it', site: 'school.example', table: 'articles', key: { slug: 'serve' }, values: { status: 'published', body_markdown: 'Two calls a month with Dana.' } }, ask);
  assert.equal(answer.kept, false);
  assert.equal(answer.wrote, null);
  assert.match(answer.says[0], /Never call me Dana/);
  assert.ok(!asked.some(request => /^INSERT/.test(request.sql)));
});

test('a site with no row, or a row naming no rules, keeps no words; a bad name is refused', async () => {
  await assert.rejects(keepPageWords({ store: 'accounts_for_who_runs_it', site: 'nowhere.example', table: 'articles', key: { slug: 'x' }, values: { title: 'Hi there' } }, askFor({ site: null }).ask), /has no site_page_sets row/);
  await assert.rejects(keepPageWords({ store: 'accounts_for_who_runs_it', site: 'a.example', table: 'articles', key: { slug: 'x' }, values: { title: 'Hi there' } }, askFor({ site: { site_database: 'x', grade_rules_databases: [] } }).ask), /names no grade_rules_databases/);
  await assert.rejects(keepPageWords({ store: 'accounts_for_who_runs_it', site: 'school.example', table: 'articles; DROP TABLE x', key: { slug: 'x' }, values: { title: 'Hi there' } }, askFor().ask), /not a table or column name/);
});

test('a client\'s own rules join the agency\'s, and a client rule with the same id replaces the agency\'s', async () => {
  const dash = rows.find(row => row.id.endsWith('em-dash'));
  const clientDash = { id: dash.id, facts: { ...dash.facts, fails_when: [{ value: 'text', op: 'matches', than: 'NEVER-IN-ANY-WORDS' }], calibration: [{ values: { text: 'NEVER-IN-ANY-WORDS' }, expect: true }, { values: { text: 'a — b' }, expect: false }] } };
  const price = { id: 'grade_rule:client-price-in-words', facts: { ...dash.facts, says: '"{text}" names a price in words', fails_when: [{ value: 'text', op: 'matches', than: '\\bdollars\\b' }], calibration: [{ values: { text: 'Two hundred dollars a month.' }, expect: true }, { values: { text: '$200 a month.' }, expect: false }] } };
  const asked = [];
  const ask = async request => {
    asked.push(request.database);
    if (/site_page_sets/.test(request.sql)) return { rows: [{ site_database: 'client_for_who_uses_it', grade_rules_databases: ['agency_for_who_runs_it', 'client_for_who_runs_it'] }] };
    return { rows: request.database === 'client_for_who_runs_it' ? [clientDash, price] : rows };
  };
  const owner = await siteRules({ store: 'agency_for_who_runs_it', site: 'client.example' }, ask);
  assert.deepEqual(asked, ['agency_for_who_runs_it', 'agency_for_who_runs_it', 'client_for_who_runs_it']);
  assert.equal(owner.rubrics.length, rows.length + 1);
  assert.equal(owner.rubrics.find(rule => rule.id === dash.id).kept_in, 'client_for_who_runs_it');
  const report = gatePageWords({ rubrics: owner.rubrics, values: { body: 'It costs two hundred dollars — every month.' } });
  assert.deepEqual(refusedBy(report), ['client-price-in-words']);
});
