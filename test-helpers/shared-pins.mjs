// pinned-files.json owns the programs and packages shared by Workshop rows. The
// runtime injects only a row's first program and its packed packages; subsidiary
// programs still need materialized declarations. Keep those copies at the owner's
// checked pins, including rows reached through a tool-row-source records file.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function rowSourceFiles(root) {
  const tools = join(root, 'tools');
  const files = new Set();
  for (const folder of readdirSync(tools, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    const card = join(tools, folder.name, 'what-this-tool-does-and-how-to-run-it.json');
    if (!existsSync(card)) continue;
    files.add(card);
    for (const { payload } of JSON.parse(readFileSync(card, 'utf8')).records ?? []) {
      const source = payload?.kind === 'tool-row-source' && payload.list?.records;
      // A source whose rows are not a records file in a package (held-key signing rows) has no declarations to keep.
      if (!source?.package) continue;
      const at = join(tools, source.package, source.file ?? 'records.json');
      if (statSync(at).isDirectory()) {
        for (const entry of readdirSync(at).filter(name => name.endsWith('.json'))) files.add(join(at, entry));
      } else files.add(at);
    }
  }
  return [...files].sort();
}

export function sharedEntry(manifest, kind, name) {
  const entry = manifest[kind]?.[name];
  return entry?.same_as ? manifest[kind]?.[entry.same_as] : entry;
}

// Preserve each tool's execution choices (warm process, search path, bounds), but
// the archive and its required runtime files come from the same shared owner.
export function withSharedPins(entry, canonical, kind) {
  if (!entry?.fetch || !canonical?.fetch) return entry;
  const result = { ...entry, fetch: structuredClone(canonical.fetch) };
  const fields = kind === 'programs' ? ['runtime_read_dirs', 'runtime_programs'] : ['version', 'archive', 'file_name'];
  for (const field of fields) if (canonical[field] !== undefined) result[field] = structuredClone(canonical[field]);
  return result;
}

// Find a complete JSON object without matching braces inside quoted values.
function objectEnd(text, start) {
  let depth = 0, quoted = false, escaped = false;
  for (let at = start; at < text.length; at += 1) {
    const char = text[at];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) return at + 1;
  }
  throw new Error('A declaration is not a complete JSON object');
}

// Replace only changed declaration maps, preserving the rest of large tool cards
// byte for byte. Schema properties and needs.programs arrays have no fetch and
// therefore do not become program declarations.
export function synchronisePinText(text, manifest) {
  const indent = text.match(/\n([ \t]+)"/)?.[1] ?? '  ';
  const edits = [];
  for (const match of text.matchAll(/"(programs|packages)"\s*:\s*\{/g)) {
    const kind = match[1];
    const start = match.index + match[0].length - 1;
    const end = objectEnd(text, start);
    const entries = JSON.parse(text.slice(start, end));
    const next = Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, withSharedPins(entry, sharedEntry(manifest, kind, name), kind)]));
    if (JSON.stringify(entries) === JSON.stringify(next)) continue;
    const prefix = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index).match(/^[ \t]*/)[0];
    edits.push({ start, end, value: JSON.stringify(next, null, indent).replaceAll('\n', '\n' + prefix) });
  }
  for (const { start, end, value } of edits.reverse()) text = text.slice(0, start) + value + text.slice(end);
  return text;
}

export function synchroniseSharedPins(root, { write = false, skip = [] } = {}) {
  const manifest = JSON.parse(readFileSync(join(root, 'pinned-files.json'), 'utf8'));
  const allowancesFile = join(root, 'test-helpers/github-release-download-upstreams.json');
  const allowancesText = readFileSync(allowancesFile, 'utf8');
  const allowances = JSON.parse(allowancesText);
  const changed = [];
  const sources = ['pinned-files.json', ...rowSourceFiles(root).map(file => relative(root, file))];
  for (const path of sources) {
    const file = join(root, path);
    if (skip.some(part => file.includes(part))) continue;
    const before = readFileSync(file, 'utf8');
    const after = path === 'pinned-files.json' ? before : synchronisePinText(before, manifest);
    if (before !== after) {
      changed.push(file);
      if (write) writeFileSync(file, after);
    }
    const releases = sharedReleasePins(JSON.parse(after), manifest);
    if (!releases.length) continue;
    const prior = allowances[path]?.third_party_github_release_downloads ?? [];
    const repositories = new Set(releases.map(row => row.repository));
    allowances[path] = { ...allowances[path], third_party_github_release_downloads: [
      ...prior.filter(row => !repositories.has(row.repository)), ...releases,
    ] };
  }
  const allowancesAfter = JSON.stringify(allowances, null, 2) + '\n';
  if (allowancesText !== allowancesAfter) {
    changed.push(allowancesFile);
    if (write) writeFileSync(allowancesFile, allowancesAfter);
  }
  return changed;
}

// The release-download gate requires exact third-party URLs in each consuming
// manifest. Materialize only the shared program pins that the file actually uses;
// the existing gate still rejects first-party release hosting and broad exceptions.
export function sharedReleasePins(document, manifest) {
  const repositories = new Map();
  const walk = value => {
    if (!value || typeof value !== 'object') return;
    for (const [name, declaration] of Object.entries(value.programs ?? {})) {
      if (!sharedEntry(manifest, 'programs', name)?.fetch) continue;
      for (const pin of Object.values(declaration?.fetch ?? {})) {
        for (const address of [pin.url, pin.checked_against]) {
          const match = typeof address === 'string' && address.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\//);
          if (match) {
            if (!repositories.has(match[1])) repositories.set(match[1], new Set());
            repositories.get(match[1]).add(address);
          }
        }
      }
    }
    for (const child of Object.values(value)) if (child && typeof child === 'object') walk(child);
  };
  walk(document);
  return [...repositories].sort(([a], [b]) => a.localeCompare(b)).map(([repository, urls]) => ({
    repository,
    reason: 'This independent upstream publishes the shared program archives and checksums pinned in pinned-files.json; this file uses those exact checked releases.',
    urls: [...urls].sort(),
  }));
}

// Workshop places are links to immutable trees. Resolve the started path so a linked place, including one with spaces,
// runs the same repair/check instead of silently doing nothing; an import from stdin is never a CLI entry.
const startedAsThisProgram = () => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
};

if (startedAsThisProgram()) {
  const write = process.argv.includes('--write');
  const changed = synchroniseSharedPins(resolve(dirname(fileURLToPath(import.meta.url)), '..'), { write });
  for (const path of changed) console.log(path);
  if (changed.length && !write) {
    console.error('Run node test-helpers/shared-pins.mjs --write after checking the publisher bytes in pinned-files.json.');
    process.exitCode = 1;
  }
}
