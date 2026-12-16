// tools/screen-arrangement/test/arranged-contents-draws-no-control.test.mjs
//
// ArrangedContents draws no control of its own (no "Arrange the ask bar" button), on any screen
// that uses it, and an arrangement a person already kept still places each caller piece. Runs the real ArrangedContents.tsx
// with the placement engine, the shared Container and the starter reader stood in for (the engine draws each piece the caller's
// registry holds, as it does for a saved layout).
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const showFolder = fileURLToPath(new URL('../show/', import.meta.url));

const standInForPlacement = {
  name: 'stand-in-for-the-placement-engine',
  setup(builder) {
    const standIns = {
      embedded: `import * as React from 'react';
        export function EmbeddedScreenArrangement(props) {
          return React.createElement(React.Fragment, null, Object.entries(props.localSurfaceContent.registry).map(([id, draw]) => React.createElement(React.Fragment, { key: id }, draw())));
        }`,
      // The shared Container draws a div and passes its data-* and hidden attributes through; the starter reader is not under test.
      ui: `import * as React from 'react';
        export function Container({ children, className, hidden, ...rest }) {
          const attributes = Object.fromEntries(Object.entries(rest).filter(([name]) => name.startsWith('data-')));
          return React.createElement('div', { className, hidden, ...attributes }, children);
        }`,
      starters: 'export const readStarterLayouts = () => [];',
    };
    builder.onResolve({ filter: /\/EmbeddedScreenArrangement$/ }, () => ({ path: 'embedded', namespace: 'stand-in' }));
    builder.onResolve({ filter: /^\.\.\/\.\.\/ui$/ }, () => ({ path: 'ui', namespace: 'stand-in' }));
    builder.onResolve({ filter: /\/starter-layouts\.ts$/ }, () => ({ path: 'starters', namespace: 'stand-in' }));
    builder.onLoad({ filter: /.*/, namespace: 'stand-in' }, ({ path }) => ({ loader: 'tsx', resolveDir: showFolder, contents: standIns[path] }));
  },
};

const bundled = await build({
  entryPoints: [`${showFolder}ArrangedContents.tsx`],
  bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', logLevel: 'silent',
  external: ['react', 'react/jsx-runtime', 'react-dom'], plugins: [standInForPlacement],
});
const module = { exports: {} };
new Function('module', 'exports', 'require', bundled.outputFiles[0].text)(module, module.exports, require);
const { ArrangedContents } = module.exports;
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const pieces = [
  { id: 'ask', label: 'Ask bar', content: React.createElement('button', { type: 'button' }, 'Send') },
  { id: 'gone', label: 'Not shown', content: null },
];
const drawn = renderToStaticMarkup(React.createElement(ArrangedContents, { pieces, arrangement: {}, keptAt: 'screen-arrangement-of::test::bottom-dock', words: { layout: 'Ask bar' } }));

test('no screen shows an Arrange button: the only button drawn is the caller\'s own', () => {
  assert.deepEqual([...drawn.matchAll(/<button\b[^>]*>(.*?)<\/button>/g)].map(match => match[1]), ['Send']);
  assert.doesNotMatch(drawn, /data-arrangement-controls|aria-pressed|Arrange|Done arranging/);
});

test('a kept arrangement still places each caller piece, and a piece with no content stays hidden', () => {
  assert.match(drawn, /data-arranged-content-piece="ask"/);
  const tagOf = id => drawn.match(new RegExp(`<div[^>]*data-arranged-content-piece="${id}"[^>]*>`))[0];
  assert.doesNotMatch(tagOf('ask'), /\bhidden\b/);
  assert.match(tagOf('gone'), /\bhidden\b/);
  assert.match(drawn, /data-arranged-contents="screen-arrangement-of::test::bottom-dock"/);
});
