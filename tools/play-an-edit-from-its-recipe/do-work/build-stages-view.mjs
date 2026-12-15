// tools/play-an-edit-from-its-recipe/do-work/build-stages-view.mjs
//
// Builds pages/stages.js and pages/stages.css, the task page's Now and History for the player's full view
// (show/stages-view.tsx), with the Workshop's own esbuild and Tailwind, as the task page builds its served page
// (tools/see-what-is-being-worked-on/task-page/do-work/build-served-page.mjs). The stylesheet carries the page shell's own
// styles made with an empty look: the colours come only from the look the player serves at /look.css (the piece owner's, else
// the Trillion look), so no look is fixed into the build. Run again after a change to the task page's show files, and commit
// the folder.
//
//   node tools/play-an-edit-from-its-recipe/do-work/build-stages-view.mjs
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '@tailwindcss/node';
import { build } from 'esbuild';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = resolve(HERE, '..');
const ROOT = resolve(TOOL, '../..');
const OUT = join(TOOL, 'pages');

mkdirSync(OUT, { recursive: true });
// The independent document needs only the stage mount. Its embedded counterpart
// passes the same mount into the player without installing a browser global.
await build({ stdin: { contents: "import {mount} from '../../see-what-is-being-worked-on/task-page/show/mount-task-page.tsx'; window.mountStages = mount;",
  resolveDir: join(TOOL, 'show'), loader:'tsx' }, bundle: true, minify: true, format: 'iife', outfile: join(OUT, 'stages.js'),
  alias: { 'trillion-workshop': ROOT }, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning' });

const scratch = mkdtempSync(join(tmpdir(), 'stages-view-'));
await build({ stdin: { contents: `export { pageShellHtml, PAGE_SECTIONS_CSS } from 'trillion-workshop/tools/ui/show/server-rendered-page/page-sections-html.mjs';
export { MARK_CSS } from 'trillion-workshop/tools/see-what-is-being-worked-on/task-page/show/task-marks.tsx';`, resolveDir: ROOT },
  bundle: true, platform: 'node', format: 'esm', outfile: join(scratch, 'shell.mjs'), alias: { 'trillion-workshop': ROOT }, logLevel: 'warning' });
const { pageShellHtml, PAGE_SECTIONS_CSS, MARK_CSS } = await import(join(scratch, 'shell.mjs'));
const shell = pageShellHtml({ title: 'Stages', look: { palette: {}, scheme: 'light', stylesheets: [] }, island: { bundle_url: 'stages.js', stylesheet_url: 'stages.css', mount_element_id: 'stages-view', inline_css: PAGE_SECTIONS_CSS } });
const styles = [...shell.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(match => match[1]).join('\n');

const folders = ['tools/see-what-is-being-worked-on/task-page/show', 'tools/show-any-file-as-itself/show', 'tools/ui/show/segmented-control', 'tools/ui/show/badge', 'tools/ui/show/line-chart'];
const sources = [...folders.flatMap(folder => readdirSync(join(ROOT, folder)).filter(file => /\.(m?[jt]sx?)$/.test(file)).map(file => join(ROOT, folder, file))), join(ROOT, 'tools/ui/show/glass-tokens.ts')];
const words = new Set(sources.flatMap(file => { const text = readFileSync(file, 'utf8'); return [...(text.match(/[^\s"'`]+/g) ?? []), ...(text.match(/[^\s"`{}]+/g) ?? [])]; }));
const compiled = await compile('@import "tailwindcss/theme.css" layer(theme);\n@import "tailwindcss/utilities.css" layer(utilities);\n', { base: join(ROOT, 'node_modules/tailwindcss'), onDependency: () => {} });
const marks = ['tools/screen-look/show/step-mark.css', 'tools/screen-look/show/nested-corners.css'].map(file => readFileSync(join(ROOT, file), 'utf8'));
writeFileSync(join(OUT, 'stages.css'), [styles, MARK_CSS, compiled.build([...words]), ...marks].join('\n'));
console.log(`built ${OUT}`);
