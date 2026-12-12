import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageFilesAfter } from '../../../test-helpers/write-package-files.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const base = '3743ddb5db6aa349fb4323ce6287e417272bc299';
const generated = JSON.parse(packageFilesAfter({ repo, base, ref: 'HEAD' }));
const ids = ['tool:transcribe-file', 'tool:hear-a-recording'];
const rows = Object.fromEntries(ids.map(id => [id, generated[id]]));
const old = JSON.parse(readFileSync(resolve(repo, 'package-files.json'), 'utf8'));
const changes = Object.keys(generated).filter(id => JSON.stringify(generated[id]) !== JSON.stringify(old[id]));
writeFileSync(process.argv[2], JSON.stringify({ base, rows, changes }, null, 2) + '\n');
console.log(JSON.stringify({ written: process.argv[2], changed_rows: changes }));
