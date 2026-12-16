// The player's one page as an ES module, for a screen that mounts it in its own pane (the workspace's review screen).
// The player answers it at /page.mjs, made from the same player.html it answers at /, so a mounted page is always the page of
// the server it talks to. Nothing copies the page into another build: on Dec 16 2026 the workspace held a copy built from the
// Workshop of Dec 15 1:52 AM CST that asked for the whole preview.mp4, while the player had moved to piece-by-piece playback,
// and the review link stayed at "Loading video..." for two minutes.
export const PAGE_GLOBALS = ['document', 'window', 'location', 'fetch', 'EventSource', 'IntersectionObserver', 'addEventListener',
  'setInterval', 'requestAnimationFrame', 'viewportHeight', 'resolveMedia'];

// {body, css, start(panel)}: the markup after <body>, the first <style>, and the page's module script run with the panel's
// own globals (a pane's document, location and fetch, scoped to the tab) in place of the window's.
export function pageModule(html) {
  const [before, rest] = String(html).split('<script type="module">');
  const body = before?.split('<body>')[1];
  const css = before?.split('<style>')[1]?.split('</style>')[0];
  const source = rest?.split('</script>')[0];
  if (!body || !css || !source) throw new Error('The player page needs a body, a stylesheet and one module script.');
  return [
    `export const body=${JSON.stringify(body)};`,
    `export const css=${JSON.stringify(css)};`,
    `export async function start({${PAGE_GLOBALS.join(',')}}) {`,
    source,
    '}',
    '',
  ].join('\n');
}
