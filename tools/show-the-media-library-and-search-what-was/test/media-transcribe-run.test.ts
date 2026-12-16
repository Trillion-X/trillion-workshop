// tools/show-the-media-library-and-search-what-was/test/media-transcribe-run.test.ts
// Media's Transcribe asks the person's one transcriber: a recording with no kept words starts one run of the workflow
// the person's `recordings` place names (tool:workflow-run-start) and answers the words once they are kept; a recording
// already transcribed is never asked again; a run that heard no words, or stopped, ends in words; a chosen language is
// refused; and every store name comes from the owner-places record.
import assert from 'node:assert/strict';
import test from 'node:test';
import { transcribeFile, wordsOfRecording, type Runner } from '../web/src/workspace/media-transcribe-run.ts';
import words from '../web/src/workspace/media-transcribe.json' with { type: 'json' };

const FILE = `1f:${'a'.repeat(64)}`;
const PLACES = { roles: {
  recordings: { credential_name: 'owner-connection', table: 'passages', media: 'media', source_kind: 'transcript-own footage clip', transcribe: 'workflow:transcribe-one' },
  tasks: { database: 'owner_tasks', caller: 'person:someone' },
} };
const PASSAGE = { start_s: 1, end_s: 2.5, words: 'Hello there', word_timings: JSON.stringify([{ text: 'Hello', start: 1, end: 1.4 }, { text: 'there', start: 1.5, end: 2.5 }]) };

/** A stand-in door: the owner-places read answers PLACES; every other run is answered by `answer` and recorded. */
function door(answer: (tool: string, input: Record<string, unknown>, count: number) => unknown) {
  const runs: { tool: string; input: Record<string, unknown> }[] = [];
  const run = (async (tool: string, input: Record<string, unknown>) => {
    if (tool === 'tool:run-sql-in-my-database' && Array.isArray(input.params) && input.params[0] === 'owner-places') {
      return { tool, exit_code: 0, result: { rows: [{ value: JSON.stringify(PLACES) }] } };
    }
    runs.push({ tool, input });
    return { tool, exit_code: 0, result: answer(tool, input, runs.filter(one => one.tool === tool).length) };
  }) as Runner;
  return { run, runs };
}

test('a recording already transcribed is answered from its kept words and never asked for again', async () => {
  const { run, runs } = door(() => ({ rows: [PASSAGE] }));
  const transcript = await transcribeFile(FILE, { run, every: 1 });
  assert.equal(transcript.text, 'Hello there');
  assert.deepEqual(transcript.segments[0].words, [{ word: 'Hello', start: 1, end: 1.4 }, { word: 'there', start: 1.5, end: 2.5 }]);
  assert.equal(runs.some(one => one.tool === words.start_tool), false, 'no run is started for a recording with kept words');
  assert.deepEqual(runs[0].input.params, [FILE, 'transcript-own footage clip']);
  assert.match(String(runs[0].input.sql), /from passages where media = \$1/);
  assert.equal(runs[0].input.credential_name, 'owner-connection');
});

test('a recording with no words starts one run of the named workflow and answers the words once they are kept', async () => {
  const { run, runs } = door((tool, _input, count) => {
    if (tool === words.start_tool) return { event_id: 'workflow-run-start:one' };
    if (tool === words.show_tool) return { runs: [{ tasks: [{ id: 't', status: 'In progress', step: 'transcribe' }] }] };
    return { rows: count >= 3 ? [PASSAGE] : [] };
  });
  const transcript = await transcribeFile(FILE, { run, every: 1 });
  assert.equal(transcript.text, 'Hello there');
  const starts = runs.filter(one => one.tool === words.start_tool);
  assert.equal(starts.length, 1, 'exactly one run is started');
  assert.deepEqual(starts[0].input, { workflow: 'workflow:transcribe-one', caller: 'person:someone', database: 'owner_tasks', input: { identity: FILE } });
});

test('a run that heard no words ends in words, and a run that stopped ends in its own words', async () => {
  const heardNothing = door(tool => tool === words.start_tool ? { event_id: 'e' }
    : tool === words.show_tool ? { runs: [{ tasks: [{ id: 't', status: 'Done', step: 'transcribe' }] }] } : { rows: [] });
  await assert.rejects(transcribeFile(FILE, { run: heardNothing.run, every: 1 }), new RegExp(words.no_speech));
  const stopped = door(tool => tool === words.start_tool ? { event_id: 'e' }
    : tool === words.show_tool ? { runs: [{ tasks: [{ id: 't', status: 'Broken', step: 'transcribe' }] }] } : { rows: [] });
  await assert.rejects(transcribeFile(FILE, { run: stopped.run, every: 1 }), new RegExp(words.stopped));
});

test('a chosen language is refused before anything runs', async () => {
  const { run, runs } = door(() => ({ rows: [] }));
  await assert.rejects(transcribeFile(FILE, { run, language: 'fr' }), new RegExp(words.no_language));
  assert.equal(runs.length, 0);
});

test('wordsOfRecording answers kept words, none for an unknown identity, and none without starting anything', async () => {
  const kept = door(() => ({ rows: [PASSAGE] }));
  const ready = await wordsOfRecording(FILE, null, kept.run);
  assert.equal(ready.state, 'ready');
  const empty = door(() => ({ rows: [] }));
  assert.deepEqual(await wordsOfRecording(FILE, FILE, empty.run), { state: 'none' });
  assert.equal(empty.runs.some(one => one.tool === words.start_tool), false);
  assert.deepEqual(await wordsOfRecording('not-an-identity', null, empty.run), { state: 'none' });
});
