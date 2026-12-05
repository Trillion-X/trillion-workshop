// A three-way merge needs the exact bytes recorded when the copy was made. Older named-import copies used their
// source repository's name and tools folder as the import root; current copies use their project's record folder.
// Reconstruct that historical form only when the current form does not match, and return neither unless its complete
// BLAKE3 is the recorded baseline. This is a baseline reader, never an import alias or a rewrite of the record.
import { fileDigest } from '../../content-identity/read-data/manifest.mjs';
import { projectModule, type CopyPlace, type OwnPlace } from '../../add-a-tool-to-a-project/read-data/project-files.ts';
import type { SourceImports } from '../../add-a-tool-to-a-project/read-data/fetch-folder.ts';

/** The original source-based import root (import-names.mjs before copy names became project-based). No address is read. */
function historicalRoot(source: { repo: string; path: string }): string | null {
  let path: string;
  try {
    path = /^[a-z][a-z+.-]*:\/\//i.test(source.repo) ? new URL(source.repo).pathname : source.repo.slice(source.repo.indexOf(':') + 1);
  } catch { return null; }
  const name = path.replace(/\/+$/, '').replace(/\.git$/, '').split('/').pop() ?? '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
  return `${name}/${source.path.split('/').slice(0, -1).join('/')}/`;
}

/** The caller has already verified raw source bytes and executable mode against the recorded source baseline. */
export function projectedBaseAtRecordedIdentity(file: string, raw: Buffer, source: { repo: string; path: string },
  own: OwnPlace, copies: CopyPlace[], expected: string, imports: SourceImports = {}): Buffer | undefined {
  const current = projectModule(file, raw, own, copies, imports).bytes;
  if (fileDigest(current) === expected) return current;
  if (own.module_requests === 'relative') return undefined;
  const root = historicalRoot(source);
  if (root === null || root === own.root) return undefined;
  const historical = projectModule(file, raw, { ...own, root }, copies, imports).bytes;
  return fileDigest(historical) === expected ? historical : undefined;
}
