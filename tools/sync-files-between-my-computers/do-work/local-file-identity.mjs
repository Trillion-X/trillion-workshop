// tools/sync-files-between-my-computers/do-work/local-file-identity.mjs
// (moved from folder-bindings.mjs identityOfFile, trillion-x 75d328b, lines 39-43)
//
// PURPOSE
//   The content identity of a file on this computer, read as a stream so memory holds one piece at a time, never the
//   whole file. The one reader of a local file's identity for this tool: folder bindings and keep-a-local-file both use it.
//   The identity itself is the Workshop's one BLAKE3 owner (tools/content-identity).
import { createReadStream } from 'node:fs';
import { makeHashCodeHasher } from '../../content-identity/read-data/identity.mjs';

export async function identityOfLocalFile(file) {
  const hasher = makeHashCodeHasher();
  for await (const piece of createReadStream(file)) hasher.update(piece);
  return hasher.identity();
}
