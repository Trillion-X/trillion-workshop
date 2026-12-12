// tools/compare-two-movements-side-by-side/tests/render-a-view.ts
//
// showInABrowser draws the same `View` in a real browser page (tools/headless-browser), for what a view draws only after it
// has measured itself, and answers `until(expression)`: true once the expression is true in the page, false after 5 s.
//
// Draws one screen file's `View` to static markup the way the site tool does on the server: the file and what it imports are
// bundled for node with esbuild (the same loader table the screen-entries build test uses), and the bundle is run once. Nothing
// is written to disk and no browser is used. The entry is named by absolute path; props are plain JSON.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { build } from 'esbuild';
import { openBrowser } from '../../headless-browser/devtools.mjs';

export async function renderAView(entry: string, props: unknown): Promise<string> {
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { View } from ${JSON.stringify(entry)};
export const html = props => renderToStaticMarkup(createElement(View, props));`,
      resolveDir: import.meta.dirname,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    // A CSS module draws as its own class names (each key answers itself), so a screen's markup shows which classes it asks for.
    plugins: [{ name: 'css-module-names', setup: b => b.onLoad({ filter: /\.module\.css$/ }, () => ({ contents: 'export default new Proxy({}, { get: (_, key) => String(key) });', loader: 'js' })) }],
    logLevel: 'silent',
    loader: { '.ts': 'ts', '.tsx': 'tsx', '.json': 'json', '.css': 'empty' },
  });
  const code = result.outputFiles[0].text;
  const module: { exports: { html?: (props: unknown) => string } } = { exports: {} };
  new Function('module', 'exports', 'require', code)(module, module.exports, createRequire(import.meta.url));
  return module.exports.html!(props);
}

export async function showInABrowser(t: TestContext, entry: string, props: unknown, { width = 1100, height = 740 } = {}) {
  const compiled = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { View } from ${JSON.stringify(entry)};
createRoot(document.querySelector('main')).render(createElement(View, ${JSON.stringify(props)}));`,
      resolveDir: import.meta.dirname,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'css-module-names', setup: b => b.onLoad({ filter: /\.module\.css$/ }, () => ({ contents: 'export default new Proxy({}, { get: (_, key) => String(key) });', loader: 'js' })) }],
    logLevel: 'silent',
    loader: { '.ts': 'ts', '.tsx': 'tsx', '.json': 'json', '.css': 'empty' },
  });
  const page = '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><main></main><script src="/bundle.js"></script>';
  const server = createServer((request, response) => {
    if (request.url === '/bundle.js') return response.writeHead(200, { 'content-type': 'text/javascript' }).end(compiled.outputFiles[0].contents);
    if (request.url === '/') return response.writeHead(200, { 'content-type': 'text/html' }).end(page);
    response.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await openBrowser(undefined, { width, height });
  t.after(() => browser.close());
  await browser.send('Runtime.enable');
  const address = server.address();
  await browser.send('Page.navigate', { url: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/` });
  const until = async (expression: string) => {
    for (let attempt = 0; attempt < 250; attempt++) {
      const { result } = await browser.send('Runtime.evaluate', { expression, returnByValue: true });
      if (result?.value) return true;
      await sleep(20);
    }
    return false;
  };
  return { until };
}
