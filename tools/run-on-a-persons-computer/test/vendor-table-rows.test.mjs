// Ported from old trillion test/vendor-table-rows.test.mjs (tag old-trillion-before-worker-retire, b6ae0ebf81), deleted by
// Trillion-X/trillion #243. The reader is src/data-rows.mjs here, held to the frozen values in
// test/fixtures/vendor-tables-golden.json. The programs now read their tables from their own tools: the readers of a link
// from tools/audio-transcription/read-data/hear-here.mjs, the speech programs and engines from
// tools/generate-speech/read-data/speak.mjs, the local models from tools/run-on-a-persons-computer/local-models.mjs; the
// storage origins (test g) read tools/price-and-sell-by-contract/records/cloud-files-origins.json, whose rows the storage-without-a-vendor
// change deleted, so that test is gone with them. Left out, each searched in
// trillion-workshop tools/, trillion-apps web/ and trillion-rust src/ with nothing running found: test a (no
// oauth-client-records.json or fixedClientIds runs), the dataRows reads of the hear, speech and local-model records files and
// the records-file family test (those files are only kept, under from-an-older-version/), firstChoiceFor (old
// src/model-routes.mjs), test f (post-place-records.json is only kept) and the origin settings (no
// cloud-files-origin-settings.json runs). The installed-set and refusal tests read a records file of the golden sign-in
// apps, written here, where the old one read records/oauth-client-records.json.
import assert from 'node:assert/strict';
import test from 'node:test';
import golden from './fixtures/vendor-tables-golden.json' with { type: 'json' };
import { dataRowKinds, dataRows } from '../../shared-code/src/data-rows.mjs';
import { linkSettings } from '../../audio-transcription/read-data/hear-here.mjs';
import { speakSettings } from '../../generate-speech/read-data/speak.mjs';
import { localModelSettings } from '../local-models.mjs';

// The rows as shipped: what placing them adds for this computer (its address, or why its door is not reported) taken off.
const shipped = rows => rows.map(({ url, not_reported, ...row }) => row);

// The shipped sign-in apps as a records file: one row of kind oauth-client per golden value, in its order.
const oauthRecords = { records: golden.oauth_clients.map(payload => ({ id: `oauth-client:${payload.clientId}`, kind: 'oauth-client', payload })) };

test('c. each program reads its settings with its tables in place', () => {
  // The repository-wide channel-table test checks the complete frozen row, including the list-only command.
  // Hearing checks every field it consumes; the golden keeps that list command unchanged.
  assert.deepEqual(linkSettings().fetchers, golden.hear_fetchers.map(({ list, ...hearing }) => hearing));
  const speak = speakSettings();
  assert.deepEqual(speak.programs, golden.speech_programs);
  // An engine row may carry `_measured`, a note of when it was timed; the golden keeps the fields the programs read.
  assert.deepEqual(speak.engines.map(({ _measured, ...engine }) => engine), golden.speech_engines);
  const models = localModelSettings();
  assert.deepEqual(shipped(models.chat), golden.local_chat);
  assert.deepEqual(models.jobs, golden.local_jobs);
  assert.deepEqual(shipped(models.classify), golden.local_classify);
  assert.deepEqual(models.offer, golden.local_offer);
  assert.ok(models.server && models.words, 'the rest of the settings file is still read');
});

test('c. a program that adjusts what it read never changes the shipped rows', () => {
  const first = localModelSettings();
  first.chat.length = 0;
  // A job that chooses its answerer names no models list (models-on-this-computer, Dec 2026); its choice is what a caller adjusts.
  first.jobs.default.choose.fit.push('changed');
  assert.deepEqual(shipped(localModelSettings().chat), golden.local_chat);
  assert.deepEqual(localModelSettings().jobs, golden.local_jobs);
});

test('the installed set, when it answers, is the table; when it does not, the shipped file is', () => {
  const mine = [{ id: 'oauth-client:mine', kind: 'oauth-client', payload: { clientId: 'mine' } }];
  assert.deepEqual(dataRows('oauth-client', oauthRecords, { installed: kind => (kind === 'oauth-client' ? mine : null) }), [{ clientId: 'mine' }]);
  assert.deepEqual(dataRows('oauth-client', oauthRecords, { installed: () => null }), golden.oauth_clients);
  assert.deepEqual(dataRows('oauth-client', oauthRecords, { installed: () => undefined }), golden.oauth_clients);
  assert.deepEqual(dataRows('oauth-client', oauthRecords, { installed: () => [] }), [], 'an installed set with none is none, not the shipped rows');
});

test('a kind the reader does not know, or a file without rows, is refused rather than read as empty', () => {
  assert.throws(() => dataRows('oauth-clients', oauthRecords), /not a kind of data row/);
  assert.throws(() => dataRows('oauth-client', {}), /no oauth-client rows/);
  assert.ok(dataRowKinds.includes('storage-origin'));
});
