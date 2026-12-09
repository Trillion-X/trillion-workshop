// Makes the one page an AI app loads to run the screen an AI wrote: the runner, the bridge and the shared view an answer
// with no screen is drawn as, in one script inside the page, and the owner's words (which requests find, keep and write
// screens) as JSON beside it, so the page reads nothing from anywhere to start. `makeScreenDocument(words)` answers the
// page's text; a computer row's unit builds it through `prepare-the-door-screen.mjs`.
// From a shell: node make-screen-document.mjs <owner-words.json> <out.html>
//
// The page wears the look every page starts with (workspace-screens page-look.mjs PAGE_LOOK, as the look's
// variables and faces, screen-look look-document-css.js), the embedded shell's own styles (screen-look
// embedded-shell-css.mjs) and the utility classes the bundled shared parts use, compiled against Screen Look's theme the
// way the workspace build compiles them (every word of every bundled source file is a candidate). The words' `css`, such
// as the owner's look.css, comes last, so the owner's look wins.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '@tailwindcss/node';
import { build } from 'esbuild';
import { aiAppViewDocument } from '../ai-app-bridge/ai-app-view-document.mjs';
import { classCandidates, workspaceUtilitiesOnlySource } from '#tools/screen-look/do-work/workspace-utility-source.mjs';
import { lookDocumentCss } from '#tools/screen-look/read-data/look-document-css.js';
import { EMBEDDED_SHELL_CSS } from '#tools/screen-look/embedded-shell-css.mjs';
import { PAGE_LOOK } from '#tools/workspace-screens/web/src/page-look.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const tailwind = dirname(createRequire(import.meta.url).resolve('tailwindcss/package.json'));
const lookTheme = fileURLToPath(import.meta.resolve('#tools/screen-look/show/coss-workspace.css'));

// The utility classes the bundle's own source files name (esbuild's inputs, relative to this folder), against Screen
// Look's theme and variants.
async function utilitiesOf(inputs) {
  const compiled = await compile(workspaceUtilitiesOnlySource(readFileSync(lookTheme, 'utf8')), { base: tailwind, onDependency: () => {} });
  const sources = Object.keys(inputs).filter(file => !file.includes('node_modules/'));
  return compiled.build([...new Set(sources.flatMap(file => classCandidates(readFileSync(join(here, file), 'utf8'))))]);
}

export async function makeScreenDocument(words) {
  const bundled = await build({
    entryPoints: [join(here, 'boot.mjs')], absWorkingDir: here, bundle: true, format: 'iife', minify: true, write: false, metafile: true,
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning',
  });
  const css = [lookDocumentCss(PAGE_LOOK.palette), EMBEDDED_SHELL_CSS, await utilitiesOf(bundled.metafile.inputs), words.css ?? ''].join('\n');
  // The words go in as JSON without `css`, which the page already carries as its style.
  const { css: _css, ...said } = words;
  return aiAppViewDocument({ hostId: words.host ?? 'screen', wordsId: 'screen-words', words: { title: words.title ?? 'Screen', ...said }, inlineScript: bundled.outputFiles[0].text, inlineCss: css });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [wordsFile, out] = process.argv.slice(2);
  if (!wordsFile || !out) throw new Error('Give the owner words file and the page to write: node make-screen-document.mjs <words.json> <out.html>');
  const page = await makeScreenDocument(JSON.parse(readFileSync(wordsFile, 'utf8')));
  writeFileSync(out, page);
  process.stdout.write(`wrote ${out}: ${page.length} bytes\n`);
}
