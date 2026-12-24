// Kinds are data: every row's icon is a real Lucide icon, every tone is a tone the look draws, the new kinds the point
// asks for exist, a quiet kind is named Servers, an unknown kind draws the fallback, and no kind name is written in the
// code of this part.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as lucide from 'lucide-react';
import { fileURLToPath } from 'node:url';
import { loadBundle } from './bundle-for-test.mjs';

const kinds = await loadBundle(fileURLToPath(new URL('../notification-kinds.ts', import.meta.url)));
const json = JSON.parse(readFileSync(new URL('../notification-kinds.json', import.meta.url), 'utf8'));
const look = readFileSync(new URL('../../../../screen-look/show/notifications.css', import.meta.url), 'utf8');
const folder = new URL('..', import.meta.url);

test('every kind row names a Lucide icon and a tone the look draws', () => {
  const tones = Object.keys(json.listing_tones);
  for (const [name, row] of Object.entries(json.kinds)) {
    assert.ok(typeof lucide[row.icon] === 'object' || typeof lucide[row.icon] === 'function', `${name}: icon ${row.icon} exists`);
    assert.ok(tones.includes(row.tone), `${name}: tone ${row.tone} is a listing tone`);
    assert.ok(look.includes(`[data-tone="${row.tone}"]`) || row.tone === 'neutral', `${name}: tone ${row.tone} is painted`);
  }
});

test('the kinds the point asks for exist as rows', () => {
  const asked = ['person-message', 'ai-working', 'ai-idle', 'ai-finished', 'ai-needs-you', 'ai-said',
    'stream-question', 'stream-donation', 'stream-new-member', 'stream-likes', 'stream-first-message', 'stream-clip-ready',
    'stream-place-offline', 'upload-finished', 'server-warning'];
  for (const name of asked) assert.ok(json.kinds[name], `${name} has a row`);
});

test('a server warning is quiet and its filter is named Servers', () => {
  assert.equal(kinds.placeOf('server-warning'), 'quiet');
  assert.equal(kinds.isQuietKind('server-warning'), true);
  assert.equal(kinds.placeNameOf('server-warning'), 'Servers');
});

test('a person message and an AI row are not quiet', () => {
  assert.equal(kinds.placeOf('person-message'), 'main');
  assert.equal(kinds.placeOf('ai-working'), 'main');
  assert.equal(kinds.placeOf('stream-question'), 'main');
});

test('an unknown kind draws the fallback icon and tone', () => {
  assert.deepEqual(kinds.kindAppearance('no-such-kind'), { icon: 'Bell', tone: 'neutral' });
  assert.deepEqual(kinds.kindAppearance(null), { icon: 'Bell', tone: 'neutral' });
});

test('no kind name is written as a literal in the code of this part', () => {
  // `working` is also the AI state that means the AI is at it now: the AI helper compares its state word, not a kind.
  const names = Object.keys(json.kinds).filter(name => name !== 'info' && name !== 'working' && name.length > 4);
  const pattern = new RegExp(`['"\`](${names.map(name => name.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join('|')})['"\`]`);
  for (const file of readdirSync(folder)) {
    if (!/\.(ts|tsx)$/.test(file)) continue;
    const source = readFileSync(new URL(file, folder), 'utf8');
    assert.doesNotMatch(source, pattern, `${file} names no kind`);
  }
});
