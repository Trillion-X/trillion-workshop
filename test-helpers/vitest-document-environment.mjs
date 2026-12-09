// test-helpers/vitest-document-environment.mjs
//
// A vitest test environment with a document (jsdom), for a test that draws a screen. Its modules load the way they do
// in Node (vite's server environment): a tool's files that read their own bytes by their file address
// (`new URL('x.wasm', import.meta.url)`) keep a file address, and a file under a folder named .git (a checkout made
// under the git directory) is not refused as the browser environment refuses it. jsdom lays nothing out, so it has no
// ResizeObserver; here one stands in that observes and never reports, as a screen that is never resized sees.
// A tool's vitest.config.mjs names it for the globs of its tests that draw (test-helpers/vitest-config.mjs `document`).
import { builtinEnvironments } from 'vitest/runtime';

class ResizeObserverOfAScreenNeverResized {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const { jsdom } = builtinEnvironments;

export default {
  ...jsdom,
  name: 'document',
  viteEnvironment: 'ssr',
  async setup(global, options) {
    const environment = await jsdom.setup(global, options);
    global.ResizeObserver ??= ResizeObserverOfAScreenNeverResized;
    return environment;
  },
};
