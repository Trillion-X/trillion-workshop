import { readFileSync } from 'node:fs';
import { prepareSource } from './contained-source.mjs';

try {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(`${JSON.stringify(await prepareSource(request, { output: process.argv[2] }))}\n`);
} catch {
  process.stderr.write('The exact reviewed renderer bundle could not be prepared; check its full commits and the fixed public source.\n');
  process.exitCode = 2;
}
