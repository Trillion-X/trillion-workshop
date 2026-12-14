// examples/standalone-workspace/build.mjs
//
// Builds a single example entry with esbuild. The arrangement's math is a separately built module.
//   node tools/workspace-screens/web/examples/standalone-workspace/build.mjs [outDir]
// buildPage({ entry, out }) builds any page entry the same way (the records test builds its own entry this way).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { compile } from '@tailwindcss/node';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';
import { workshopShellImportsPlugin } from '../../../../workspace-pieces/scripts/workshop-shell-imports.mjs';
import { partSideEffectsPlugin } from '../../../../check-bundle-package-boundaries/scripts/part-side-effects.mjs';
import { barrelImportsPlugin } from '../../../../check-bundle-package-boundaries/scripts/barrel-imports.mjs';
import { partsAreToolsPlugin } from '../../scripts/parts-are-tools.mjs';
import { namedIconsPlugin } from '../../../../send-to-trillion-from-my-browser/scripts/named-icons.mjs';
import { walkthroughsPlugin } from '../../scripts/walkthroughs-plugin.mjs';
import { workspaceUtilitySource } from '../../../../screen-look/do-work/workspace-utility-source.mjs';
import { lightThemeCss } from '../../../../check-bundle-package-boundaries/scripts/light-theme.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../../../..');
const web = resolve(here, '../..');
const tools = resolve(here, '../../../..');
const modules = join(root, 'tools/build-engine-modules-for-web-hosts/built-stored-bytes');


async function accountOffers() {
  const owners = [];
  for (const folder of readdirSync(tools)) {
    const path = join(tools, folder, 'part.json');
    if (!existsSync(path)) continue;
    const { roles, exports } = JSON.parse(readFileSync(path, 'utf8'));
    if (roles?.['native-screens']) owners.push(join(tools, folder, exports[roles['native-screens']]));
  }
  if (owners.length !== 1) throw Error('Expected one native screen discovery owner');
  const { offeredScreenModules } = await import(owners[0]);
  const { noOwnerAddressesIn } = await import(join(web, 'scripts/no-owner-gate.mjs'));
  const { rows, modules, surfaces } = offeredScreenModules(root, address => {
    if (!noOwnerAddressesIn(address).length) return true;
    console.warn('This door has no provider for a required address', address);
    return false;
  });
  const imports = [...modules].map(([key, file]) => JSON.stringify(key) + ':()=>import(' + JSON.stringify(file) + ')');
  return {
    loader: 'js', resolveDir: root,
    contents: [
      'export const rows=' + JSON.stringify(rows),
      'export const modules={' + imports.join(',') + '}',
      'export default ' + JSON.stringify(surfaces),
    ].join(';'),
  };
}

const aliases = {
  name: 'standalone-workspace-aliases',
  setup(builder) {
    builder.onResolve({ filter: /^offered-screen-rows$/ }, ({path}) => ({path, namespace: 'offers'}));
    builder.onLoad({ filter: /.*/, namespace: 'offers' }, accountOffers);
    // An owned document imported as a tab shares its markup and ES module
    // with its standalone entry. Only local build inputs become code.
    builder.onLoad({ filter: /\.css$/ }, ({path, suffix}) => suffix === '?text'
      ? {loader:'text', contents:readFileSync(path,'utf8')} : undefined);
    builder.onLoad({ filter: /\.html$/ }, ({path, suffix}) => {
      if (suffix !== '?document') return;
      const html = readFileSync(path, 'utf8');
      const [before, source] = html.split('<script type="module">');
      const body = before.split('<body>')[1];
      const css = before.split('<style>')[1]?.split('</style>')[0];
      if (!body || !css || !source) throw Error('Expected a document with a body, stylesheet and module: ' + path);
      const fields = 'document,window,location,fetch,EventSource,IntersectionObserver,addEventListener,setInterval,requestAnimationFrame,viewportHeight,resolveMedia';
      return {loader:'js', contents:[
        'export const body=' + JSON.stringify(body) + ';',
        'export const css=' + JSON.stringify(css) + ';',
        'export async function start({' + fields + '}) {',
        source.split('</script>')[0],
        '}'
      ].join('\n')};
    });
    // A screen with its own npm dependencies still shares the host renderer.
    const host = createRequire(join(root, 'package.json'));
    builder.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, ({path}) => ({path:host.resolve(path)}));
    builder.onResolve({ filter: /^screen-arrangement-in-the-page$/ }, () => ({ path: join(modules, 'screen-arrangement/screen_arrangement.js') }));
    builder.onResolve({ filter: /^screen-arrangement-bytes$/ }, () => ({ path: join(modules, 'screen-arrangement/screen_arrangement_bg.wasm') }));
    builder.onResolve({ filter: /^trillion-workshop\/(.*)$/ }, args => ({ path: join(root, args.path.slice('trillion-workshop/'.length)) }));
    // The page's own `#` imports (web/package.json) for files outside web/, which esbuild resolves from their own package.
    // Files the Workshop keeps beside the page under another folder (the page's build answers them the same way).
    builder.onResolve({ filter: /(^|\/)first-answers\.json$/ }, () => ({ path: join(web, 'src/workspace/first-answers.json') }));
    builder.onResolve({ filter: /^#workspace-records$/ }, () => ({ path: join(tools, 'records-door/show/records.ts') }));
    builder.onResolve({ filter: /^#workspace-list-rules$/ }, () => ({ path: join(tools, 'keep-lists-of-rows/show/workspace/list-rules.ts') }));
    builder.onResolve({ filter: /^#workspace\/(.*)$/ }, args => ({ path: join(web, 'src/workspace', args.path.slice('#workspace/'.length)) }));
  },
};

// Tests pass one entry, with optional fixtures beside it.
export async function buildPage({ entry, out, html = join(here, 'index.html'), files = [], plugins = [], pages }) {
  const barrels = barrelImportsPlugin(tools);
  const output = new Map();
  const emit = (page, bytes) => {
    if (!page || page.startsWith('/') || page.split('/').some(part => !part || part === '.' || part === '..')) throw Error('Invalid output path ' + page);
    if (output.has(page)) throw Error('Repeated output path ' + page);
    output.set(page, Buffer.from(bytes));
  };
  // The shipped tours, one JSON file per tour, as the page fetches them (build-workspace.mjs writes them the same way).
  const walkthroughFiles = readdirSync(join(web, 'src/workspace/walkthroughs')).filter(file => file.endsWith('.json')).sort().map(file => `src/workspace/walkthroughs/${file}`);
  emit('walkthroughs.json', `[${walkthroughFiles.map(file => JSON.stringify(JSON.parse(readFileSync(join(web, file), 'utf8')))).join(',')}]`);
  const result = await build({
    absWorkingDir: here, write: false,
    entryPoints: { 'standalone-workspace': entry },
    splitting: entry === join(web, 'src/workspace/account-workspace.ts'),
    chunkNames: 'modules/[name]-[hash]',
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', jsx: 'automatic', minify: true,
    outdir: out, entryNames: '[name]', assetNames: '[name]-[hash]', metafile: true, logLevel: 'warning', legalComments: 'none',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.css': 'css', '.wasm': 'file', '.json': 'json' },
    plugins: [
      namedIconsPlugin(web, [join(web, 'src'), tools]),
      partSideEffectsPlugin(tools),
      workshopShellImportsPlugin(web, { modules: join(root, 'node_modules'), workshop: root }),
      partsAreToolsPlugin(web, tools),
      barrels.plugin,
      walkthroughsPlugin({ publicNamed: './', toursName: 'walkthroughs.json', walkthroughFiles, root: web }),
      aliases,
      ...plugins,
    ],
  });
  // The stylesheet the page draws with, assembled as the workspace build assembles its own (scripts/build-workspace.mjs):
  // the utility classes the bundled code names (Tailwind over the look's source), the looks the workspace lists, the light
  // theme's tokens, and the page's own rules.
  const look = file => readFileSync(join(tools, 'screen-look/show', file), 'utf8');
  const LOOKS = JSON.parse(readFileSync(join(web, 'scripts/workspace-looks.json'), 'utf8'));
  const tailwindSource = workspaceUtilitySource(look('coss-workspace.css'));
  const compiled = await compile(tailwindSource, { base: join(root, 'node_modules/tailwindcss'), onDependency: () => {} });
  const sources = Object.keys(result.metafile.inputs).map(input => resolve(here, input)).filter(file => file.startsWith(`${tools}/`) && /\.(m?[jt]sx?)$/.test(file));
  const candidates = new Set();
  for (const file of sources) for (const word of [...(readFileSync(file, 'utf8').match(/[^\s"'`]+/g) ?? []), ...(readFileSync(file, 'utf8').match(/[^\s"`{}]+/g) ?? [])]) candidates.add(word);
  const utilities = compiled.build([...candidates]);
  let bundledCss = '';
  for (const file of result.outputFiles) {
    const name = relative(out, file.path);
    if (name === 'standalone-workspace.css') bundledCss = file.text;
    else emit(name, file.contents);
  }
  const lightTheme = lightThemeCss(tools, [tailwindSource, utilities, ...LOOKS.map(look), ...sources.map(file => readFileSync(file, 'utf8'))]);
  const stylesheet = (await transform([utilities, look('fonts.css'), ...LOOKS.map(look), lightTheme, readFileSync(join(tools, 'ui/show/twenty/record-table.css'), 'utf8'), bundledCss].join('\n'), { loader: 'css', minify: true, logLevel: 'silent' })).code;
  emit('standalone-workspace.css', stylesheet);
  if (html) emit('index.html', readFileSync(html));
  for (const [from, to] of files) emit(to, readFileSync(from));
  const fonts = join(tools, 'screen-look/show/fonts');
  for (const file of readdirSync(fonts).sort()) emit('fonts/' + file, readFileSync(join(fonts, file)));
  if (pages) {
    for (const [page, bytes] of output) pages.push({page, bytes});
  } else {
    writePages(out, [...output].map(([page, bytes]) => ({page, bytes})));
  }
  // The bundle's metafile, so a caller can list the packages the page ships (scripts/open-source-notices.mjs).
  return result.metafile;

}

// A hosted account supplies no executable entry, offers, records or replacement document.
export async function accountPages() {
  if (arguments.length) throw Error('The account build does not take host overrides');
  const pages = [];
  // esbuild needs a base for relative imports even when writing only to memory.
  await buildPage({ entry: join(web, 'src/workspace/account-workspace.ts'), out: join(here, 'out'), html: null, pages });
  const bytes = Buffer.from( `<!doctype html>
<html lang="en" data-theme="paper" data-account-session="/api/auth/get-session?disableCookieCache=true" data-sign-in="/sign-in">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Workspace</title><link rel="stylesheet" href="/standalone-workspace.css"></head>
<body><p id="loading" role="status">Opening workspace…</p>
<script type="module" src="/standalone-workspace.js"></script></body></html>`);
  return [...pages, {page: 'index.html', bytes}];
}

function writePages(out, pages) {
  for (const {page, bytes} of pages) {
    const file = join(out, page);
    mkdirSync(dirname(file), {recursive:true});
    writeFileSync(file, bytes);
  }
}

export async function buildAccountPage(out) {
  writePages(out, await accountPages());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw Error('Expected only the output folder for the account workspace');
  await buildAccountPage(resolve(process.argv[2]));
}
