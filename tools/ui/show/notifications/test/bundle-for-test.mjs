// Bundles one real source file (with its imports) and loads it as a module, so the tests run the code the page runs.
// Not a test file: the tests import it.
import { build } from 'esbuild';

export async function loadBundle(entry) {
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' }, logLevel: 'silent',
    // A package written for Node asks for its built-ins with require.
    banner: { js: `import { createRequire as nodeRequire } from 'node:module'; const require = nodeRequire(${JSON.stringify(entry)});` },
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}

// The store asks the page's show rules and says arrivals on the happened channel; a test has no page, so these answer
// as a page with nothing to say does.
if (typeof globalThis.window === 'undefined') {
  globalThis.window = { dispatchEvent() { return true; }, addEventListener() {}, removeEventListener() {} };
}
