import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const outfile = process.env.BITFIELD_PACKAGE_BUILD_OUTPUT || process.argv[2];
if (!outfile) throw new Error('Name the output file for the document link-preview module.');

await build({
  entryPoints: [fileURLToPath(new URL('./mount-document-link-previews.tsx', import.meta.url))],
  outfile,
  bundle: true,
  platform: 'browser',
  format: 'esm',
  jsx: 'automatic',
  minify: true,
});
