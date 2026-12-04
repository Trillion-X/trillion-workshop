// The cited-video card's look draws every duration and curve from the look's motion variables and every colour from its colour
// variables: no literal time, curve or colour appears in SOURCE_CITATION_CSS. Run: node --test test/motion-tokens.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../CitedVideo.tsx', import.meta.url), 'utf8');
const css = /export const SOURCE_CITATION_CSS = `([\s\S]*?)`;/.exec(source)?.[1] ?? '';

test('the card has a look to read', () => assert.ok(css.length > 500));

test('every animation and transition names look variables for its time and curve, never a literal', () => {
  const timed = css.split('\n').flatMap(line => [...line.matchAll(/(?:animation|transition)\s*:\s*([^;}]+)/g)].map(m => m[1]));
  assert.ok(timed.length >= 10);
  for (const value of timed) {
    if (value.trim() === 'none') continue;
    for (const part of value.split(/,(?![^(]*\))/)) {
      const text = part.trim();
      if (text === 'none') continue;
      assert.match(text, /var\(--motion-[a-z]+\)|calc\(var\(--motion-[a-z]+\)/, `no motion variable in: ${text}`);
      assert.doesNotMatch(text.replace(/var\([^)]*\)/g, ''), /\d+(\.\d+)?m?s\b|cubic-bezier|ease-in|ease-out|\bease\b/, `a literal time or curve in: ${text}`);
    }
  }
});

test('the one linear curve is the preview clock and nothing else', () => {
  // A linear-gradient is a fill, not a curve: only a timing word `linear` counts.
  const lines = css.split('\n').filter(line => /\blinear\b(?!-gradient)/.test(line));
  assert.ok(lines.every(line => line.includes('progress')));
});

test('no colour is written as a literal', () => {
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|(?<![-\w])(white|black)(?![-\w])/);
});

test('reduced motion removes the movement and keeps the fade', () => {
  const block = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
  assert.match(block, /source-citation-in/);
  assert.doesNotMatch(block, /translate|scale/);
});
