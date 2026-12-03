// A screen look may name another look by address (`based_on`): its tokens are the base's tokens with its own laid over them.
// No look in this file is the site's or the app's; the rule is the same for any look.
import test from 'node:test';
import assert from 'node:assert/strict';
import { layerScreenLookTheme, resolveScreenLookPalette } from '../read-data/resolve-screen-look-palette.js';

const colour = (key, value) => ({ key, label: key, description: key, kind: 'color', value, css_variable: `--${key}` });
const BASE = 'package::screen-look::published-record::editable-theme::base';
const MIDDLE = 'package::screen-look::published-record::editable-theme::middle';
const LOOKS = {
  [BASE]: { id: 'base', tokens: [colour('black-pure', '#f4f0e8'), colour('accent-primary', '#ff1d1d'), colour('text-primary', '#191919')] },
};
const lookup = (address) => LOOKS[address] ?? null;

test('a look based on another has the base\'s tokens', () => {
  const layered = layerScreenLookTheme({ id: 'child', based_on: BASE, tokens: [] }, lookup);
  assert.deepEqual(layered.tokens.map((token) => [token.key, token.value]), [['black-pure', '#f4f0e8'], ['accent-primary', '#ff1d1d'], ['text-primary', '#191919']]);
  assert.equal(layered.id, 'child');
  assert.ok(!('based_on' in layered));
  const palette = resolveScreenLookPalette({ id: 'child', based_on: BASE, tokens: [] }, lookup);
  const baseOnly = resolveScreenLookPalette(LOOKS[BASE]);
  assert.deepEqual(palette, baseOnly);
  assert.equal(palette['--button-primary-bg'], '#ff1d1d');
});

test('its own tokens win over the base\'s, and a token the base lacks is added', () => {
  const child = { id: 'child', based_on: BASE, tokens: [colour('black-pure', '#f7f7f7'), colour('color-info', '#2563eb')] };
  const layered = layerScreenLookTheme(child, lookup);
  const value = (key) => layered.tokens.find((token) => token.key === key)?.value;
  assert.equal(value('black-pure'), '#f7f7f7');
  assert.equal(value('accent-primary'), '#ff1d1d');
  assert.equal(value('color-info'), '#2563eb');
  assert.equal(layered.tokens.length, 4);
  const palette = resolveScreenLookPalette(child, lookup);
  assert.equal(palette['--bg-primary'], '#f7f7f7');
  assert.equal(palette['--button-primary-bg'], '#ff1d1d');
  assert.equal(LOOKS[BASE].tokens[0].value, '#f4f0e8', 'the base is not changed');
});

test('a chain of looks layers from the far base up', () => {
  const looks = { ...LOOKS, [MIDDLE]: { id: 'middle', based_on: BASE, tokens: [colour('text-primary', '#222222')] } };
  const palette = resolveScreenLookPalette({ id: 'top', based_on: MIDDLE, tokens: [colour('accent-primary', '#0000ff')] }, (address) => looks[address]);
  assert.equal(palette['--bg-primary'], '#f4f0e8');
  assert.equal(palette['--text-primary'], '#222222');
  assert.equal(palette['--accent-primary'], '#0000ff');
});

test('a base no look has is refused, and so is a base with no way to read it', () => {
  assert.throws(() => resolveScreenLookPalette({ id: 'child', based_on: 'package::nowhere', tokens: [] }, lookup), /which no look has/);
  assert.throws(() => resolveScreenLookPalette({ id: 'child', based_on: BASE, tokens: [] }), /needs a way to read it/);
  assert.throws(() => resolveScreenLookPalette({ id: 'child', based_on: 7, tokens: [] }, lookup), /address of another look/);
});

test('looks based on each other in a circle are refused, and a look based on itself too', () => {
  const looks = {
    [BASE]: { id: 'base', based_on: MIDDLE, tokens: [] },
    [MIDDLE]: { id: 'middle', based_on: BASE, tokens: [] },
  };
  assert.throws(() => resolveScreenLookPalette({ id: 'top', based_on: BASE, tokens: [] }, (address) => looks[address]), /in a circle/);
  const own = { [BASE]: { id: 'base', based_on: BASE, tokens: [] } };
  assert.throws(() => resolveScreenLookPalette(own[BASE], (address) => own[address]), /in a circle/);
});

test('a look with no base resolves as before', () => {
  assert.equal(layerScreenLookTheme(LOOKS[BASE]), LOOKS[BASE]);
});
