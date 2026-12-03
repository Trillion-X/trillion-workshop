// Compare committed Workshop cards and manifests. An upstream exception belongs
// to the owning card or manifest and names exact URLs.
import { execFileSync } from 'node:child_process';

const CARD = 'what-this-tool-does-and-how-to-run-it.json';
const MANIFEST_UPSTREAMS = 'test-helpers/github-release-download-upstreams.json';
const EXCEPTIONS = 'third_party_github_release_downloads';
const RELEASE_CDN = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com',
  'github-releases.githubusercontent.com']);
const WEB_RELEASE = /^\/([^/]+)\/([^/]+)\/releases\/(?:download\/|latest\/download\/)/i;
const API_RELEASE = /^\/repos\/([^/]+)\/([^/]+)\/releases\/assets\//i;
const ADDRESSES = /(?:\bhttps?:)?\/\/[^\s"'<>\x60,;()+]+/gi;

function releaseDownload(address) {
  if (!/github/i.test(address) && !address.includes('%')) return null;
  let url;
  try {
    url = new URL(address.startsWith('//') ? 'https:' + address : address);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const path = url.pathname.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  if (RELEASE_CDN.has(host)) {
    if (host !== 'objects.githubusercontent.com' || /^\/(?:github-production-release-asset[^/]*|github-releases)\//i.test(path)) {
      return { repository: null };
    }
    return null;
  }
  if (host === 'api.github.com') return releaseRepository(API_RELEASE.exec(path));
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  return releaseRepository(WEB_RELEASE.exec(path));
}

function releaseRepository(match) {
  return match ? { repository: `${match[1]}/${match[2]}`.toLowerCase() } : null;
}

function monitored(path) {
  if (path === MANIFEST_UPSTREAMS) return false;
  if (!/\.(?:json|jsonc|ya?ml|toml|xml|manifest|webmanifest)$/i.test(path)) return false;
  if (/(?:^|\/)(?:tests?|__tests__|fixtures|vendor|node_modules)(?:\/|$)/i.test(path)) return false;
  return /^tools\//.test(path) || !path.includes('/') || /(?:manifest|tool-card|pinned-files)/i.test(path);
}

function ownerCard(path) {
  const packed = /^tools\/use-your-tools-from-a-shell\/do-work\/packs\/tools\/([^/]+)\//.exec(path);
  const tool = packed ?? /^tools\/([^/]+)\//.exec(path);
  return tool ? `tools/${tool[1]}/${CARD}` : path;
}

function* addresses(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^(?:https?:)?\/\/[^\s"'<>]+$/i.test(trimmed)) {
      yield trimmed;
      return;
    }
    for (const match of value.matchAll(ADDRESSES)) yield match[0];
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      yield* addresses(key);
      yield* addresses(child);
    }
  }
}

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
}

function read(repo, tree, path) {
  if (!git(repo, '--literal-pathspecs', 'ls-tree', '--name-only', '-z', tree, '--', path)) return null;
  return git(repo, 'cat-file', 'blob', `${tree}:${path}`);
}

function parse(path, source) {
  if (source === null) return null;
  return /\.(?:json|webmanifest)$/i.test(path) ? JSON.parse(source) : source;
}

function allowedAddresses(document, path, firstParty) {
  const rows = document?.[EXCEPTIONS];
  if (rows === undefined) return new Set();
  if (!Array.isArray(rows)) throw new Error(`${path} must list ${EXCEPTIONS} as an array`);
  const urls = new Set();
  for (const { repository, reason, urls: releases } of rows) {
    if (typeof repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repository) || firstParty.has(repository.toLowerCase().split('/')[0])
      || typeof reason !== 'string' || !reason.trim() || !Array.isArray(releases) || !releases.length) {
      throw new Error(`${path} must name an independent upstream repository, a reason and its exact release URLs`);
    }
    for (const url of releases) {
      if (typeof url !== 'string' || !/^https:\/\/(?:github\.com|api\.github\.com)\//i.test(url)
        || releaseDownload(url)?.repository !== repository.toLowerCase()) {
        throw new Error(`${path} declares a release URL outside ${repository}: ${url}`);
      }
      urls.add(url);
    }
  }
  return urls;
}

function disallowed(document, allowed) {
  const result = new Map();
  for (const url of addresses(document)) {
    if (releaseDownload(url) && !allowed.has(url)) result.set(url, (result.get(url) ?? 0) + 1);
  }
  return result;
}

export function newReleaseDownloads(repo, base, tip, firstPartyOwners) {
  if (!firstPartyOwners?.length) throw new Error('The push gate has no declared first-party GitHub owners');
  const firstParty = new Set(firstPartyOwners.map(owner => owner.toLowerCase()));
  const changed = git(repo, 'diff', '--no-renames', '--name-only', '-z', base, tip, '--').split('\0');
  const readCache = new Map();
  const documents = (tree, path) => {
    const key = `${tree}:${path}`;
    if (!readCache.has(key)) readCache.set(key, parse(path, read(repo, tree, path)));
    return readCache.get(key);
  };
  const allowances = new Map();
  const declared = (tree, path) => {
    const key = `${tree}:${path}`;
    if (!allowances.has(key)) allowances.set(key, allowedAddresses(documents(tree, path), path, firstParty));
    return allowances.get(key);
  };
  const allowed = (tree, path) => {
    const owner = ownerCard(path);
    const manifests = documents(tree, MANIFEST_UPSTREAMS);
    const manifest = manifests && Object.hasOwn(manifests, path) ? manifests[path] : null;
    return new Set([
      ...declared(tree, owner), ...declared(tree, path),
      ...allowedAddresses(manifest, `${MANIFEST_UPSTREAMS}:${path}`, firstParty),
    ]);
  };
  const contents = (tree, path) => {
    const value = documents(tree, path);
    if (value && typeof value === 'object' && Object.hasOwn(value, EXCEPTIONS)) {
      const { [EXCEPTIONS]: _, ...data } = value;
      return data;
    }
    return value;
  };

  const paths = new Set(changed.filter(monitored));
  if (changed.includes(MANIFEST_UPSTREAMS)) {
    for (const tree of [base, tip]) {
      for (const path of Object.keys(documents(tree, MANIFEST_UPSTREAMS) ?? {})) {
        if (!monitored(path)) throw new Error(`${MANIFEST_UPSTREAMS} names an unchecked manifest: ${path}`);
        paths.add(path);
      }
    }
  }
  // A card edit can withdraw an exception that a separate manifest was using.
  for (const card of changed.filter(path => monitored(path) && path.endsWith('/' + CARD))) {
    const before = allowed(base, card);
    if (![...before].some(url => !allowed(tip, card).has(url))) continue;
    const folder = card.slice(0, -CARD.length);
    const roots = [folder, 'tools/use-your-tools-from-a-shell/do-work/packs/' + folder];
    for (const path of git(repo, 'ls-tree', '-r', '--name-only', '-z', tip, '--', ...roots).split('\0')) {
      if (monitored(path) && ownerCard(path) === card) paths.add(path);
    }
  }
  const findings = [];
  for (const path of paths) {
    const after = disallowed(contents(tip, path), allowed(tip, path));
    if (!after.size) continue;
    const before = disallowed(contents(base, path), allowed(base, path));
    for (const [url, count] of after) {
      if (count > (before.get(url) ?? 0)) findings.push(`${path}: ${url}`);
    }
  }
  return findings;
}

if (process.argv[1] === '-' || (process.argv[1] && startedAsThisProgram())) {
  try {
    const [repo, base, tip, ...firstPartyOwners] = process.argv.slice(2);
    const findings = newReleaseDownloads(repo, base, tip, firstPartyOwners);
    if (findings.length) {
      console.error('Use the B2 downloads store for our releases. For a third-party upstream, declare the exact URL and why in the owning tool card or manifest (strict manifests use test-helpers/github-release-download-upstreams.json).');
      for (const finding of findings) console.error(finding);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`The release-download gate could not check the pushed tree: ${error.message}`);
    process.exitCode = 2;
  }
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
