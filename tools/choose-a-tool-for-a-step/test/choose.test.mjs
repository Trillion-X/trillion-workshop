// The step chooser: a step names kinds, the cards say who takes and makes them; nothing here names a tool.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chooseTools, chooseForStep, readCards, commercialUse } from '../do-work/choose.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const cards = readCards(root);
const row = (id, takes, makes, extra = {}) => ({ id, status: 'active', licence_class: 'licence:permissive', capability: { does: id, takes, makes }, provenance: { last_pushed_at: '2026-01-01T00:00:00Z' }, ...extra });

test('a step that makes a kind is offered only tools whose card makes it and takes something the step has', () => {
  const rows = [row('a', ['footage'], ['transcripts']), row('b', ['screens'], ['transcripts']), row('c', ['footage'], ['render'])];
  assert.deepEqual(chooseTools(rows, { takes: ['footage'], makes: ['transcripts'] }).chosen.map(t => t.id), ['a']);
  assert.deepEqual(chooseTools(rows, { makes: ['transcripts'] }).chosen.map(t => t.id), ['a', 'b']);
  assert.throws(() => chooseTools(rows, { takes: ['footage'] }), /what it needs made/);
});

test('order is by facts only: fewest extra makes, then most taken, then words, then class, then id', () => {
  const rows = [
    row('z-wide', ['footage'], ['transcripts', 'render']),
    row('m-copyleft', ['footage'], ['transcripts'], { licence_class: 'licence:copyleft' }),
    row('n-permissive', ['footage'], ['transcripts']),
    row('k-words', ['footage', 'music_track'], ['transcripts'], { capability: { does: 'transcribe spoken interviews', takes: ['footage', 'music_track'], makes: ['transcripts'] } }),
  ];
  const ask = { takes: ['footage', 'music_track'], makes: ['transcripts'], words: 'interviews' };
  assert.deepEqual(chooseTools(rows, ask).chosen.map(t => t.id), ['k-words', 'n-permissive', 'm-copyleft', 'z-wide']);
  assert.deepEqual(chooseTools([...rows].reverse(), ask).chosen.map(t => t.id), ['k-words', 'n-permissive', 'm-copyleft', 'z-wide']);
});

test('commercial work never gets a tool whose card says no, and says why it was left out', () => {
  const rows = [row('open', ['music_track'], ['music_track']), row('weights', ['music_track'], ['music_track'], { commercial_use: 'no', licence_conditions: ['Non-commercial only.'] }), row('nohost', ['music_track'], ['music_track'], { licence_class: 'licence:no-hosting-rights' })];
  const answer = chooseTools(rows, { takes: ['music_track'], makes: ['music_track'], commercial: true });
  assert.deepEqual(answer.chosen.map(t => t.id), ['open']);
  assert.deepEqual(answer.left_out.map(t => t.id), ['weights', 'nohost']);
  assert.match(answer.left_out[0].why, /Non-commercial only/);
  assert.equal(chooseTools(rows, { makes: ['music_track'] }).chosen.length, 3);
  assert.equal(commercialUse(rows[2]), 'no');
});

test('the real cards: every tool row says a capability, so a step can choose among all of them', () => {
  assert.ok(cards.length >= 51, `${cards.length} cards state a capability`);
});

// Four real steps of workflow:make-one-piece-of-content-from-audience-to-publish and its parts, each as the kinds it has and needs.
const steps = {
  'filmed-points (search the person\'s recordings for what was said): footage in, transcripts out': { takes: ['footage'], makes: ['transcripts'], commercial: true },
  'audience (read comments and metadata of public videos): a web address in, footage out': { takes: ['files'], makes: ['footage'], commercial: true, words: 'download video web address' },
  'make-one-piece-edit (cut the film): footage and graphics in, a render out': { takes: ['footage', 'graphic'], makes: ['render'], commercial: true },
  'make-one-piece-sound (music for the cut): a music track in, a music track out': { takes: ['music_track'], makes: ['music_track'], commercial: true },
};
for (const [name, request] of Object.entries(steps)) {
  test(`real step ${name}`, () => {
    const answer = chooseForStep(request, root);
    assert.ok(answer.chosen.length >= 1, 'at least one tool fits');
    for (const tool of answer.chosen) {
      assert.ok(request.makes.every(kind => tool.makes.includes(kind)), `${tool.id} makes what was asked`);
      assert.ok(tool.takes.some(kind => request.takes.includes(kind)), `${tool.id} takes something the step has`);
      assert.equal(tool.commercial_use, 'yes', `${tool.id} is fit for commercial work`);
    }
    const noCommercial = cards.filter(card => commercialUse(card) === 'no' && card.capability.makes.includes(request.makes[0]) && card.capability.takes.some(kind => request.takes.includes(kind)));
    assert.deepEqual(answer.left_out.map(t => t.id).sort(), noCommercial.map(card => card.id).sort(), 'every fitting tool that forbids commercial work is left out, and only those');
  });
}

test('the music step leaves out the tool whose model weights are non-commercial, and the same step without commercial offers it', () => {
  const asked = { takes: ['music_track'], makes: ['music_track'] };
  const strict = chooseForStep({ ...asked, commercial: true }, root);
  const open = chooseForStep(asked, root);
  assert.ok(strict.left_out.length >= 1);
  for (const gone of strict.left_out) assert.ok(open.chosen.some(t => t.id === gone.id), `${gone.id} is offered when the work is not commercial`);
});
