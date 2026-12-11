// This workflow entry point composes the speech producer with the two existing
// read capabilities. The workflow names both adapters in its program arguments.
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import { sayLines, speakSettings, takeScope } from '../read-data/speak.mjs';
import { narrationTakeReader } from './read-a-kept-narration-take.mjs';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);

try {
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const { take_owner: owner } = request;
  const settings = speakSettings();
  let readKeptTake;
  const { hear_model: hearModel, pace } = request.take_checks ?? {};
  const checkFiles = process.argv.slice(4);
  if (typeof hearModel === 'string' && hearModel) checkFiles.push(hearModel);
  const paths = checkFiles.map(file => file.replace(/^~(?=\/|$)/, os.homedir()));
  const scope = owner && hearModel ? await takeScope(request, { settings, checkFiles: paths, pace }) : null;
  if (scope) {
    const { keptReader, sqlReader } = await import(pathToFileURL(process.argv[2]).href);
    const { filesReader } = await import(pathToFileURL(process.argv[3]).href);
    const argv = sqlReader();
    if (!argv) throw new Error('This computer has no narration owner database reader.');
    readKeptTake = narrationTakeReader({ ...owner, maxBytes: settings.keep.max_bytes }, {
      readSql: keptReader(argv),
      openFiles: filesReader,
    });
  }
  console.log(JSON.stringify({ result: await sayLines({ ...request, take_key_scope: scope }, { settings, readKeptTake }) }));
} catch (error) {
  console.log(JSON.stringify({ error: String(error?.message ?? error) }));
  process.exitCode = 1;
}
