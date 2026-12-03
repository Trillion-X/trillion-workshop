import { readFileSync, writeFileSync } from 'node:fs';
import { renderRecordPublicationProjection } from './render-public-page.mjs';

if (startedAsThisProgram()) {
  const [envelopePath, outputPath] = process.argv.slice(2);
  if (!envelopePath) {
    console.error('Give the path of the envelope file: node render-public-page-cli.mjs ENVELOPE.json [OUTPUT.html]');
    process.exit(1);
  }
  try {
    const output = renderRecordPublicationProjection(JSON.parse(readFileSync(envelopePath, 'utf8')));
    if (outputPath) {
      writeFileSync(outputPath, output.artifact.bytes);
      const { bytes, ...facts } = output.artifact;
      console.log(JSON.stringify({ artifact: { ...facts, byte_length: Buffer.byteLength(bytes) }, proof: output.proof, written: outputPath }));
    } else {
      console.log(JSON.stringify(output));
    }
  } catch (error) {
    console.error(`The page could not be written: ${error.message}. Check that the envelope is JSON with publication_descriptor and source_record.`);
    process.exit(1);
  }
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
