// tools/start-a-computer/do-work/check-a-sites-release.mjs
//
// Purpose
//   A site is served only from a release whose source passes that site's own rules. A unit that declares the site it serves
//   (`serves_site: { site, store }`: the site, and the account's database that keeps its site_page_sets row) is applied only
//   when, before any write:
//     1. the site's row names its source repository (source_repository), the folders that hold what its pages draw
//        (one_look_roots) and its words files (page_words_files: [{ path, notes? }], notes being the file's top-level keys
//        that are notes about the words, not words a page shows);
//     2. the release the unit serves (its source.repository at its source.commit) names the commit it was made from, in the
//        release tree's site.json: source: { repository, commit }, the repository being the row's source_repository;
//     3. that source commit, fetched here, breaks no one-look rule under the row's roots (tools/screen-look/do-work/
//        check-one-look.mjs, its rules always that checker's) and its words files pass the page-words gate with the
//        site's grade_rule rows (tools/page-critic/do-work/gate-page-words.mjs).
//   Anything that cannot be read (the row, the rules, a fetch, a file, site.json) refuses the apply: the check fails closed,
//   never skips.
//
//   import { checkSiteReleases, GIT_ADDRESS, runHere } from './check-a-sites-release.mjs';
//   checkSiteReleases(runs, { held, ask, here }) -> [{ unit, site, release, source, one_look, words }] for each unit
//   that serves a site ([] when none does); throws a refusal (exit 2) naming each finding otherwise.
//   `ask` is tool:run-sql-in-my-database's call (ask(request) -> { rows }), `here` runs a program on this computer.
//
// Non-negotiable invariants
//   1. Fail closed: a missing field, row, rule, file or fetch refuses the apply before any write.
//   2. A key the unit names (source.credential) reaches git only through an ssh-agent for one fetch, on standard input,
//      as build-from-source.sh does on the computer; it is never written to a file, argv or the answer.
//   3. Where a site keeps its pages and words is its row's, the rules are their owners': this file names no folder, no
//      rule and no site.
//   4. The fetched copy is this run's own folder inside the declared scratch root (read-data/settings.json
//      site_release_checks.scratch_folder, inside the computer's cache folder), removed when the check ends.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lookFiles, oneLookFindings, scanRoots } from '../../screen-look/do-work/check-one-look.mjs';
import { gatePageWords, siteRules } from '../../page-critic/do-work/gate-page-words.mjs';
import { computerCacheFolder } from '../../process-session/do-work/computer-cache-folder.mjs';

const { site_release_checks: CHECKS } = JSON.parse(readFileSync(new URL('../read-data/settings.json', import.meta.url), 'utf8'));

/** The declared scratch root a site check fetches into: settings.json site_release_checks.scratch_folder, inside the
 *  computer's cache folder. */
export const scratchRoot = (env = process.env) => join(computerCacheFolder(env), CHECKS.scratch_folder);

/** A git address a computer or this program fetches from: https://, ssh:// or user@host:path. */
export const GIT_ADDRESS = /^(https:\/\/|ssh:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)\S+$/;
const COMMIT = /^[0-9a-f]{40}$/;
const HOST = /^[A-Za-z0-9.-]+$/;
const DATABASE = /^[a-z_][a-z0-9_]*$/;
const REPOSITORY_PATH = /^[A-Za-z0-9_@-][A-Za-z0-9_.@-]*(?:\/[A-Za-z0-9_@-][A-Za-z0-9_.@-]*)*$/;

const refused = message => Object.assign(new Error(message), { exit: 2 });

/** Run a program on this computer: its standard output as bytes, or an error with its standard error. */
export function runHere(argv, { input, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env } : {}) });
    const out = [], err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(Buffer.concat(err).toString('utf8').trim() || `${argv[0]} exited ${code}`))));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

/** The units of a computer row's runs that declare the site they serve, each field checked. */
function siteUnits(runs) {
  return runs.units.filter(unit => unit.serves_site !== undefined).map(unit => {
    const { serves_site: serves, source } = unit, name = unit.unit;
    if (!serves || typeof serves !== 'object' || Object.keys(serves).sort().join() !== 'site,store' || !HOST.test(serves.site ?? '') || !DATABASE.test(serves.store ?? '')) {
      throw refused(`${name} serves_site is { site, store }: the site's host name and the account's database that keeps its site_page_sets row. Apply refused before any write.`);
    }
    if (!source || !GIT_ADDRESS.test(source.repository ?? '') || !COMMIT.test(source.commit ?? '')) {
      throw refused(`${name} serves ${serves.site}: its source needs repository, the git address of its release, and commit, the release's full commit id. Apply refused before any write.`);
    }
    if (source.credential !== undefined && (typeof source.credential !== 'string' || !Array.isArray(source.host_keys) || !source.host_keys.length)) {
      throw refused(`${name} source credential is the vault name of an SSH key, and needs host_keys: the known_hosts lines of the repository's host. Apply refused before any write.`);
    }
    return unit;
  });
}

/** The site's row facts this check reads: its source repository, one-look roots and words files. */
async function siteFacts({ site, store }, ask) {
  const found = await ask({ database: store, sql: 'SELECT source_repository, one_look_roots, page_words_files FROM public.site_page_sets WHERE site = $1', params: [site] });
  const row = found?.rows?.[0];
  if (!row) throw new Error(`${site} has no site_page_sets row in ${store}`);
  const words = typeof row.page_words_files === 'string' ? JSON.parse(row.page_words_files) : row.page_words_files;
  if (!GIT_ADDRESS.test(row.source_repository ?? '')) throw new Error(`${site}'s row names no source_repository, the git address of the site's source`);
  if (!Array.isArray(row.one_look_roots) || !row.one_look_roots.length) throw new Error(`${site}'s row names no one_look_roots, the folders of its source that hold what its pages draw`);
  scanRoots(row.one_look_roots);
  if (!Array.isArray(words) || !words.every(file => file && typeof file === 'object' && REPOSITORY_PATH.test(file.path ?? '')
    && (file.notes === undefined || (Array.isArray(file.notes) && file.notes.every(key => typeof key === 'string'))))) {
    throw new Error(`${site}'s row names no page_words_files, a list of { path, notes? } (an empty list when the site keeps no words files)`);
  }
  return { source_repository: row.source_repository, roots: row.one_look_roots, words };
}

/** Fetch one commit into the bare copy `copy`: with the unit's key in an ssh-agent for this one fetch when it names one. */
async function fetchCommit(copy, { repository, commit }, key, here) {
  if (key === null) return here(['git', '-C', copy.git, 'fetch', '-q', '--no-tags', '--depth', '1', repository, commit]);
  return here(['sh', '-c', 'eval "$(ssh-agent -s)" >/dev/null && trap "ssh-agent -k >/dev/null" EXIT && ssh-add -q - && '
    + 'GIT_SSH_COMMAND="ssh -F /dev/null -o IdentityAgent=$SSH_AUTH_SOCK -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$3" '
    + 'git -C "$0" fetch -q --no-tags --depth 1 "$1" "$2"', copy.git, repository, commit, copy.known_hosts], { input: `${key}\n` });
}

/** Check one unit's release against its site's rules; the findings, or the facts read when there are none. */
async function checkOne(unit, { held, ask, here }) {
  const { site, store } = unit.serves_site, { source } = unit;
  const facts = await siteFacts({ site, store }, ask);
  const owner = await siteRules({ store, site }, ask);
  const key = source.credential === undefined ? null : held[source.credential];
  if (key !== null && (typeof key !== 'string' || !key)) throw new Error(`the release is fetched with the key held under the vault name ${source.credential}: hand it on descriptor 5`);
  const root = scratchRoot();
  mkdirSync(root, { recursive: true });
  const work = realpathSync(mkdtempSync(join(root, 'release-')));
  try {
    const copy = { git: join(work, 'copy.git'), known_hosts: join(work, 'known_hosts') };
    await here(['git', 'init', '-q', '--bare', copy.git]);
    if (key !== null) writeFileSync(copy.known_hosts, `${source.host_keys.join('\n')}\n`);
    await fetchCommit(copy, source, key, here);
    let made;
    try { made = JSON.parse((await here(['git', '-C', copy.git, 'show', `${source.commit}:site.json`])).toString('utf8')).source; }
    catch (error) { throw new Error(`the release ${source.commit} has no readable site.json (${error.message})`); }
    if (!made || typeof made !== 'object' || !GIT_ADDRESS.test(made.repository ?? '') || !COMMIT.test(made.commit ?? '')) {
      throw new Error(`the release ${source.commit} names no source in its site.json: source: { repository, commit }, the commit it was made from`);
    }
    if (made.repository !== facts.source_repository) throw new Error(`the release ${source.commit} was made from ${made.repository}, not ${site}'s source_repository ${facts.source_repository}`);
    await fetchCommit(copy, made, key, here);
    const tree = join(work, 'tree');
    mkdirSync(tree);
    const paths = [...facts.roots, ...facts.words.map(file => file.path)];
    await here(['tar', '-x', '-C', tree], { input: await here(['git', '-C', copy.git, 'archive', '--format=tar', made.commit, '--', ...paths]) });
    const files = lookFiles(tree, facts.roots);
    const looks = oneLookFindings(files, tree, facts.roots);
    const words = facts.words.map(file => {
      const values = JSON.parse(readFileSync(join(tree, file.path), 'utf8')), notes = file.notes ?? [];
      if (notes.length && (!values || typeof values !== 'object' || Array.isArray(values))) throw new Error(`${site}'s row names notes of ${file.path}, which holds no JSON object of keys`);
      const shown = notes.length ? Object.fromEntries(Object.entries(values).filter(([name]) => !notes.includes(name))) : values;
      return { path: file.path, judged: gatePageWords({ rubrics: owner.rubrics, values: shown }) };
    });
    const said = [
      ...looks.map(found => `${found.file}:${found.line}: ${found.rule}: ${found.text}`),
      ...[...new Map(looks.map(found => [found.rule, found.says]))].map(([rule, says]) => `${rule}: ${says}`),
      ...words.flatMap(({ path, judged }) => judged.says.map(says => `${path}: ${says}`)),
    ];
    return {
      said,
      checked: {
        unit: unit.unit, site, release: source.commit, source: { repository: made.repository, commit: made.commit },
        one_look: { roots: facts.roots, files: files.length },
        words: words.map(({ path, judged }) => ({ path, lines: judged.lines, left_for_the_page: judged.left_for_the_page.length })),
      },
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Every unit of the request's row that serves a site, checked before any write; the facts each check read. */
export async function checkSiteReleases(runs, { held = {}, ask = null, here = runHere } = {}) {
  const checked = [];
  for (const unit of siteUnits(runs)) {
    const { site } = unit.serves_site;
    if (typeof ask !== 'function') throw refused(`${unit.unit} serves ${site}: this computer names no SQL reader (the local_reader of tools/run-sql-in-my-database's computer settings), so the site's row and rules cannot be read. Apply refused before any write.`);
    let result;
    try { result = await checkOne(unit, { held, ask, here }); }
    catch (error) { throw refused(`${unit.unit} serves ${site}: ${error.message}. Apply refused before any write.`); }
    if (result.said.length) {
      throw refused(`${unit.unit} serves ${site}: its source ${result.checked.source.repository} ${result.checked.source.commit} breaks the site's rules. Apply refused before any write.\n${result.said.join('\n')}`);
    }
    checked.push(result.checked);
  }
  return checked;
}
