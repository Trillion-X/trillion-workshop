// tools/tell-when-a-wake-cannot-run-here/do-work/first-byte.mjs
//
// The container tool `tool:read-the-first-byte-of-a-share-link`: reads `Range: bytes=0-0` from one share link and answers the
// HTTP status. It holds no value and its card names no host (`invoke.public_read`): it reaches the public address of the link it is given,
// a link the person's own Files made, so the share host is the person's own, read at run time;
// tool:tell-when-a-wake-cannot-run-here holds the findings store's connection and so can reach no share host itself.
//
// Input {url}. Answer {status} (the share route's HTTP status, 206 when it serves a byte range) or {status: null, words}
// when nothing answered. The link carries its key: nothing this tool prints carries it (redact.mjs). Ports
// ai-command-center .claude/hooks/lib/runs_here_alarm.py `first_byte`.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { redact } from './redact.mjs';

const SETTINGS = JSON.parse(readFileSync(new URL('../read-data/settings.json', import.meta.url), 'utf8'));

/** The share route's answer to the first-byte range for `url`: {status} or {status: null, words}. Never throws. */
export async function firstByte(url, fetchImpl = fetch) {
  try {
    const answer = await fetchImpl(url, { headers: { range: SETTINGS.first_byte_range, 'user-agent': 'runs-here share look' },
      signal: AbortSignal.timeout(SETTINGS.first_byte_timeout_ms) });
    await answer.body?.cancel();
    return { status: answer.status };
  } catch (error) {
    return { status: null, words: redact(`the share route did not answer: ${error?.cause?.message ?? error?.message ?? error}`) };
  }
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { url } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (typeof url !== 'string' || url === '') throw new Error('The input is {url}: the share link to read.');
  process.stdout.write(`${redact(JSON.stringify(await firstByte(url)))}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${redact(error?.message ?? error)}\n`);
    process.exit(1);
  });
}
