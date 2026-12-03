// test/judge-live-measures.test.mjs
// tools/check-every-screen-at-every-width/judge-live-measures.mjs holds tool:check-live-screens' measures to a bar and a look.
// The look here is part of a real pursuit's site_look (Dec 3 2026); the answers are shaped as the live tool gives them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeLiveMeasures, lookColours, nearestInLook, parseColour } from '../judge-live-measures.mjs';

const LOOK = [
  { name: 'accent-primary', value: '#008652' },
  { name: 'ink', value: '#0f172a' },
  { name: 'text-secondary', value: 'rgba(15,23,42,.72)' },
  { name: 'bg-primary', value: 'color(srgb 0.962667 0.962353 0.961098)' },
  { name: 'site-nav-bar-border', value: '1px solid rgba(15,23,42,.1)' },
  { name: 'on-accent', value: '#ffffff' },
  { name: 'text-primary', value: '#000000' },
  { name: 'font-primary', value: "'SF Pro Text', sans-serif" },
];
const BAR = { same_column: [{ a: 'hero', b: 'body' }], no_sideways_scroll_views: ['phone'] };
const box = (left, width) => ({ left, width, content_left: left, content_width: width });
const seen = (property, value, srgb) => ({ property, value, srgb, count: 1, where: 'a', text: 'words' });
const screensOf = views => ({ pages: [{ id: 'article', views }] });
const viewOf = (view, measures) => ({ view, new: { status: 200, measures } });
const clean = (view, width) => viewOf(view, {
  window_width: width, page_width: width,
  boxes: { hero: [box(16, width - 32)], body: [box(16, width - 32)] },
  colours: [seen('color', 'rgb(0, 134, 82)', [0, 134, 82, 1]), seen('background-color', 'rgba(0, 0, 0, 0.05)', [0, 0, 0, 0.05]), seen('color', 'rgb(247, 247, 247)', [247, 247, 247, 1])],
});

test('every colour a look row writes is read, a border value gives its colour, a font gives none', () => {
  const names = lookColours(LOOK).map(colour => colour.name);
  assert.deepEqual(names, ['transparent', 'accent-primary', 'ink', 'text-secondary', 'bg-primary', 'site-nav-bar-border', 'on-accent', 'text-primary']);
  assert.deepEqual(parseColour('#0f172a'), [15, 23, 42, 1]);
  assert.deepEqual(parseColour('rgba(15,23,42,.72)'), [15, 23, 42, 0.72]);
  assert.deepEqual(parseColour('rgb(0 134 82 / 50%)'), [0, 134, 82, 0.5]);
  assert.equal(parseColour('12px'), null);
});

test('a token, a token at any alpha and a mix of two tokens are look colours; an off-brand purple is not', () => {
  const colours = lookColours(LOOK);
  assert.equal(nearestInLook([0, 134, 82, 1], colours).off, 0);
  assert.equal(nearestInLook([0, 134, 82, 0.12], colours).off, 0, 'color-mix of the accent and transparent');
  assert.ok(nearestInLook([127, 194, 168, 1], colours).off <= 1, 'color-mix of the accent and white');
  assert.ok(nearestInLook([108, 76, 244, 1], colours).off > 40, 'purple #6c4cf4');
});

test('a clean page passes at 390 and 1440', () => {
  const answer = judgeLiveMeasures(screensOf([clean('phone', 390), clean('desktop', 1440)]), LOOK, BAR);
  assert.equal(answer.passed, true, JSON.stringify(answer.failures));
});

test('a body narrower than its header, a page wider than the phone and a purple link each fail by name', () => {
  const narrow = clean('desktop', 1440);
  narrow.new.measures.boxes.body = [box(380, 680)];
  narrow.new.measures.boxes.hero = [box(144, 1152)];
  const wide = clean('phone', 390);
  wide.new.measures.page_width = 452;
  wide.new.measures.colours.push(seen('color', 'rgb(108, 76, 244)', [108, 76, 244, 1]));
  const answer = judgeLiveMeasures(screensOf([wide, narrow]), LOOK, BAR);
  assert.equal(answer.passed, false);
  assert.deepEqual(answer.failures.map(failure => [failure.view, failure.check]), [['phone', 'sideways-scroll'], ['phone', 'colour'], ['desktop', 'same-column']]);
  assert.match(answer.failures[1].detail, /rgb\(108, 76, 244\)/);
});

test('a view with no measures, a skipped view and a missing box fail as not measured, never pass', () => {
  const missing = clean('desktop', 1440);
  delete missing.new.measures.boxes.body;
  const answer = judgeLiveMeasures(screensOf([{ view: 'phone', skipped: 'until' }, viewOf('tablet', undefined), missing]), LOOK, BAR);
  assert.deepEqual(answer.failures.map(failure => failure.check), ['not-measured', 'not-measured', 'not-measured']);
});

test('the tool row entry takes one input of screens, look and bar', async () => {
  const { judgeLiveScreens } = await import('../judge-live-measures.mjs');
  assert.equal(judgeLiveScreens({ screens: screensOf([clean('phone', 390)]), look: LOOK, bar: BAR }).passed, true);
  assert.throws(() => judgeLiveScreens({ look: LOOK }), /tool:check-live-screens' answer/);
});
