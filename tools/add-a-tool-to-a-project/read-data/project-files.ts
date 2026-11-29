import { posix } from 'node:path';
import { fileDigest } from '../../content-identity/read-data/manifest.mjs';
import { isCode, isRelative, replaceRequests, requestsIn } from '../../move-code-between-trees/read-data/imports.mjs';
import type { Fetched, FileMap } from './fetch-folder.ts';
import { isInsidePath } from './registry.ts';

export type ToolLocation = { source: string; at: string };

/** Render relative module references in the project tree while leaving the verified source bytes untouched. */
export function projectModule(file: string, bytes: Buffer, own: ToolLocation, locations: ToolLocation[]): Buffer {
  if (!isCode(file) || !bytes.includes('../') || bytes.includes(0)) return bytes;
  if (locations.every(location => posix.relative(own.source, location.source) === posix.relative(own.at, location.at))) return bytes;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) return bytes;
  const sourceDir = posix.dirname(posix.join(own.source, file));
  const projectDir = posix.dirname(posix.join(own.at, file));
  const edits: Array<{ start: number; end: number; specifier: string }> = [];
  for (const request of requestsIn(text)) {
    if (!isRelative(request.specifier)) continue;
    const [specifier] = request.specifier.split(/[?#]/u, 1);
    const target = posix.normalize(posix.join(sourceDir, specifier));
    if (target === own.source || target.startsWith(own.source + '/')) continue;
    const matches = locations.filter(location => (location.at === '' || isInsidePath(location.at)) &&
      (target === location.source || target.startsWith(location.source + '/')));
    if (!matches.length) continue;
    const longest = Math.max(...matches.map(location => location.source.length));
    const destinations = new Set(matches.filter(location => location.source.length === longest)
      .map(location => posix.join(location.at, target.slice(location.source.length))));
    if (destinations.size > 1) throw new Error(`${file}: ${request.specifier} resolves to multiple copied tool folders.`);
    const [destination] = destinations;
    if (posix.normalize(posix.join(projectDir, specifier)) === destination) continue;
    const relativePath = posix.relative(projectDir, destination);
    const relative = relativePath.startsWith('../') ? relativePath : `./${relativePath}`;
    const suffix = (specifier.endsWith('/') && !relative.endsWith('/') ? '/' : '') + request.specifier.slice(specifier.length);
    const quote = text[request.start - 1];
    let written = JSON.stringify(relative + suffix).slice(1, -1);
    if (quote !== '"') written = written.replaceAll(quote, '\\' + quote);
    if (quote === '`') written = written.replaceAll('${', '\\${');
    edits.push({ ...request, specifier: written });
  }
  return edits.length ? Buffer.from(replaceRequests(text, edits)) : bytes;
}

export function projectCopy(fetched: Fetched, own: ToolLocation, locations: ToolLocation[]): { files: Fetched['files']; projected: FileMap } {
  const projected: FileMap = {};
  const files: Fetched['files'] = fetched.files.map(([path, bytes, executable]) => {
    const placed = projectModule(path, bytes, own, locations);
    if (placed !== bytes) projected[path] = fileDigest(placed);
    return [path, placed, executable];
  });
  return { files, projected };
}
