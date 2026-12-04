// A test file's own Files caller book, with the labels its streams read under released. Import it before the stream: the stream
// finds its book by FILES_PROXY_STATE, and a test must never write releases into the real one. Each test file runs in its own process.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noLimitBytes, releaseOnStart } from '../do-work/caller-read-budget.mjs';

export const book = mkdtempSync(join(tmpdir(), 'caller-book-'));
process.env.FILES_PROXY_STATE = book;

/** Release labels (and no more) in `folder`, each with its own cap: a number, or none stated. */
export function released(labels, { folder = book, cap_bytes = noLimitBytes } = {}) {
  for (const label of labels) releaseOnStart(folder, { label, cap_bytes, lane: 'test', lead: 'test-lead' });
}
