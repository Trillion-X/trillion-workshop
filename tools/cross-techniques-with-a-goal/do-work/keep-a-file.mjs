// tools/cross-techniques-with-a-goal/do-work/keep-a-file.mjs
//
// Purpose
//   The one way this tool keeps a file other runs may read: its text is written whole under a name only this call uses, then
//   renamed onto the file, so a reader sees the old file or the new one and never half of one.
//     keepFile(file, text)
//
// Non-negotiable invariants
//   1. The name the text is first written under is unique to the call (process id and a random part), so two runs keeping the
//      same file at once never share it. Why (Dec 3 2026): two runs shared one `<file>.part`; the first rename took it away and
//      the second's rename failed with ENOENT.
//   2. A write that fails leaves no part file behind.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { randomBytes } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';

export function keepFile(file, text) {
  const part = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.part`;
  try {
    writeFileSync(part, text);
    renameSync(part, file);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}
