// test-helpers/imports-past-public-files.mjs
//
// Each tool under tools/ is one owner. Code in one tool may reach another tool's file only when that owner names the file
// in its part.json (`public`, a file, a folder ending in '/', or a pattern with '*'; or a value of `exports`). An import
// that reaches any other file of another tool is an import past that owner's public files: the importer now depends on
// how the owner is laid out inside, and the owner cannot move or delete the file without breaking it. Dec 8 2026: six
// tools' screens and about 140 files in 35 tools reached the retired workspace app (tools/workspace-screens) this way,
// because its part.json named all of web/src/ public; screens carried the old app however often it was cleaned.
//
//   1. Read from git objects at `ref`, never the working tree, so a gate judges the commit being pushed.
//   2. No tool is named here. Every code file under tools/ is read, except test code (a folder's test/ and *.test.*),
//      kept old copies (from-an-older-version/), installed packages and built output (show/built/, built-stored-bytes/).
//   3. An import is followed as the page builder and Node follow it: a relative path; '#tools/*' (the root package.json);
//      a '#name' of the importing tool's own package.json `imports`; and the page builder's own names (the web shell's
//      package.json `imports`, tools/workspace-screens/web/package.json while that shell exists). A bare package name, a
//      page address (/pages/tool:...) and a path that reaches no file are not judged.
//
//   importsPastPublicFiles({ repo, ref }) -> { byOwner: { owner: count }, edges: [{ from, spec, to, owner }], total }
//   baselineEdges({ repo, ref, mainRef }) -> { base, edges, compiled }: the exact imports test/imports-past-public-files.json lists
//     at the merge-base of `ref` with `mainRef` (origin/main), never at `ref`, so a change cannot raise its own allowance.
//     When `ref` is that merge-base (it is main's tip) or main is not known, the baseline is `ref`'s parent. A baseline
//     commit that keeps no list is judged by its own scan.
//   edgesBeyond(edges, baseline) -> the edges whose (from, to) pair the baseline does not list. One dropped and one added
//     is one beyond, whatever the counts; a removal is never beyond.
//
// Run `node test-helpers/imports-past-public-files.mjs [ref] [--write]` to print the counts, or (--write) to rewrite
// test/imports-past-public-files.json (the exact list) from them.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { specsOf } from './tool-row-imports.mjs';

const CODE = /\.(?:[cm]?[jt]sx?)$/;
const SET_ASIDE = /(?:^|\/)(?:test|tests|__tests__|from-an-older-version|node_modules|built|built-stored-bytes)\//;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const ENDINGS = ['', '.ts', '.tsx', '.mjs', '.js', '.jsx', '.json', '/index.ts', '/index.tsx', '/index.mjs', '/index.js'];
// The page builder's shell: its package.json `imports` are names every page may use.
const SHELL_PACKAGE = 'tools/workspace-screens/web/package.json';

const toolOf = path => path.split('/')[1];

function readBlobs(repo, entries, texts = {}) {
  if (!entries.length) return [];
  if (Object.keys(texts).length) {
    const read = readBlobs(repo, entries.filter(entry => !(entry.path in texts)));
    return entries.map(entry => entry.path in texts ? texts[entry.path] : read.shift());
  }
  const out = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], { input: entries.map(entry => entry.blob).join('\n') + '\n', maxBuffer: 1 << 30 });
  const read = [];
  let at = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const header = out.indexOf(10, at);
    const size = Number(out.subarray(at, header).toString().split(' ')[2]);
    read.push(out.subarray(header + 1, header + 1 + size).toString('utf8'));
    at = header + 1 + size + 1;
  }
  return read;
}

const patternOf = text => new RegExp('^' + text.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');

/** The paths an owner names public, as a test of a path inside the owner's folder. */
export function publicTest(part) {
  const entries = [...(Array.isArray(part?.public) ? part.public : []), ...Object.values(part?.exports ?? {})]
    .filter(entry => typeof entry === 'string' && entry.length > 0)
    .map(entry => entry.replace(/^\.\//, ''));
  return inside => entries.some(entry => entry.includes('*') ? patternOf(entry).test(inside)
    : entry.endsWith('/') ? inside.startsWith(entry) : inside === entry);
}

/** An `imports` value as the browser build reads it: a path, or a conditions object. */
function importTarget(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') for (const key of ['browser', 'import', 'default']) if (typeof value[key] === 'string') return value[key];
  return null;
}

function namedImport(map, folder, spec) {
  for (const [name, value] of Object.entries(map ?? {})) {
    const target = importTarget(value);
    if (!target || !target.startsWith('./')) continue;
    if (name === spec) return posix.join(folder, target);
    if (name.endsWith('*') && spec.startsWith(name.slice(0, -1)) && target.includes('*')) {
      return posix.join(folder, target.replace('*', spec.slice(name.length - 1)));
    }
  }
  return null;
}

export const BASELINE_FILE = 'test/imports-past-public-files.json';

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const edgeKey = edge => `${edge.from}\0${edge.to}`;

export function baselineEdges({ repo, ref = 'HEAD', mainRef = 'origin/main' }) {
  const tip = git(repo, 'rev-parse', `${ref}^{commit}`);
  let base;
  try { base = git(repo, 'merge-base', ref, mainRef); } catch { base = tip; }
  if (base === tip) base = git(repo, 'rev-parse', `${ref}^`);
  let kept;
  try { kept = JSON.parse(git(repo, 'show', `${base}:${BASELINE_FILE}`)); } catch { kept = {}; }
  // `compiled` is the page build's list (compiled_edges) at the base, or undefined when the base keeps none yet.
  return { base, edges: Array.isArray(kept.edges) ? kept.edges : importsPastPublicFiles({ repo, ref: base }).edges,
    compiled: Array.isArray(kept.compiled_edges) ? kept.compiled_edges : undefined };
}

export function edgesBeyond(edges, baseline) {
  const listed = new Set(baseline.map(edgeKey));
  return edges.filter(edge => !listed.has(edgeKey(edge)));
}

/** `texts` gives a path's text in place of its bytes at `ref` (a test's own case, or a change not yet committed). */
export function importsPastPublicFiles({ repo, ref = 'HEAD', texts = {} }) {
  const listing = execFileSync('git', ['-C', repo, 'ls-tree', '-r', ref, '--', 'tools', 'package.json'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const all = new Set();
  const code = [];
  const parts = [];
  const packages = [];
  // A path `texts` gives null is gone; one it gives text that `ref` does not hold is a new file.
  const listed = listing.split('\n').map(line => /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line)).filter(Boolean)
    .map(([, blob, path]) => ({ blob, path })).filter(({ path }) => texts[path] !== null);
  const held = new Set(listed.map(({ path }) => path));
  for (const [path, text] of Object.entries(texts)) if (text !== null && !held.has(path)) listed.push({ blob: null, path });
  for (const { blob, path } of listed) {
    all.add(path);
    if (/^tools\/[^/]+\/part\.json$/.test(path)) parts.push({ blob, path });
    else if (path === 'package.json' || path === SHELL_PACKAGE || /^tools\/[^/]+\/package\.json$/.test(path)) packages.push({ blob, path });
    else if (CODE.test(path) && path.split('/').length > 2 && !SET_ASIDE.test(path) && !TEST_FILE.test(path)) code.push({ blob, path });
  }
  const json = text => { try { return JSON.parse(text); } catch { return null; } };
  const publicOf = new Map(readBlobs(repo, parts, texts).map((text, index) => [toolOf(parts[index].path), publicTest(json(text))]));
  const importsOf = new Map(readBlobs(repo, packages, texts).map((text, index) => [packages[index].path, json(text)?.imports ?? {}]));
  const fileAt = path => ENDINGS.map(ending => path + ending).find(candidate => all.has(candidate))
    ?? (/\.js$/.test(path) ? ['.ts', '.tsx'].map(ending => path.replace(/\.js$/, ending)).find(candidate => all.has(candidate)) : undefined);

  const resolveSpec = (from, spec) => {
    const clean = spec.split('?')[0];
    if (clean.startsWith('./') || clean.startsWith('../')) return fileAt(posix.normalize(posix.join(posix.dirname(from), clean)));
    if (!clean.startsWith('#')) return undefined;
    const tool = `tools/${toolOf(from)}`;
    const named = namedImport(importsOf.get(`${tool}/package.json`), tool, clean)
      ?? namedImport(importsOf.get('package.json'), '.', clean)
      ?? namedImport(importsOf.get(SHELL_PACKAGE), posix.dirname(SHELL_PACKAGE), clean);
    return named ? fileAt(posix.normalize(named)) : undefined;
  };

  const edges = [];
  readBlobs(repo, code, texts).forEach((text, index) => {
    const from = code[index].path;
    for (const spec of specsOf(text)) {
      const to = resolveSpec(from, spec);
      if (!to || !to.startsWith('tools/') || to.split('/').length < 3) continue;
      const owner = toolOf(to);
      if (owner === toolOf(from)) continue;
      const inside = to.split('/').slice(2).join('/');
      if (inside === 'part.json' || publicOf.get(owner)?.(inside)) continue;
      edges.push({ from, spec, to, owner });
    }
  });
  const byOwner = {};
  for (const edge of edges) byOwner[edge.owner] = (byOwner[edge.owner] ?? 0) + 1;
  return { byOwner: Object.fromEntries(Object.entries(byOwner).sort(([a], [b]) => a.localeCompare(b))), edges, total: edges.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  // --working PATH...: judge these paths as they are on disk now (a missing one as deleted), the rest at ref.
  const at = process.argv.indexOf('--working');
  const named = at < 0 ? [] : process.argv.slice(at + 1).filter(argument => !argument.startsWith('--'));
  const ref = (at < 0 ? process.argv.slice(2) : process.argv.slice(2, at)).find(argument => !argument.startsWith('--')) ?? 'HEAD';
  const texts = Object.fromEntries(named.map(path => [path, existsSync(join(repo, path)) ? readFileSync(join(repo, path), 'utf8') : null]));
  const { byOwner, edges, total } = importsPastPublicFiles({ repo, ref, texts });
  if (process.argv.includes('--write')) {
    // The page build's list (compiled_edges, kept by hand and only shrinking) is not a file scan's: a rewrite keeps it.
    const kept = JSON.parse(readFileSync(new URL('../test/imports-past-public-files.json', import.meta.url), 'utf8'));
    writeFileSync(new URL('../test/imports-past-public-files.json', import.meta.url), JSON.stringify({
      _what: 'Every import from one tool into a file of another tool that its part.json does not name public (test-helpers/imports-past-public-files.mjs). The test reads this list at the merge-base with origin/main, so it can only shrink; the outcome is none. A file another tool needs is named in its owner\'s part.json, or moves to the owner whose job it is.',
      total,
      edges: edges.map(({ from, spec, to }) => ({ from, spec, to })).sort((a, b) => edgeKey(a).localeCompare(edgeKey(b))),
      _what_compiled_edges: kept._what_compiled_edges,
      compiled_edges: kept.compiled_edges,
    }, null, 2) + '\n');
  }
  const top = Object.entries(byOwner).sort(([, a], [, b]) => b - a).slice(0, 25);
  console.log(`${total} imports past an owner's public files`);
  for (const [owner, count] of top) console.log(`${String(count).padStart(6)}  ${owner}`);
}
