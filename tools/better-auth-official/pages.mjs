// The sign-in pages' answers, read from pages/routes.json: which sections answer a GET of an address (first match wins) inside the
// one shared shell (pages/shell.html), the script assets under assets_path, and the headers every page answer carries (its
// content security policy).
import { readFileSync } from 'node:fs';
import { readSettings } from './settings.mjs';

const pages = new URL('./pages/', import.meta.url);
export const table = JSON.parse(readFileSync(new URL('routes.json', pages), 'utf8'));
const shell = readFileSync(new URL('shell.html', pages), 'utf8');
// What pages say that is not theirs to know comes from settings: {{minutes}} is how long a code works, and the site block (settings.site)
// says whose sign-in this is: {{name}}, {{cli}}, {{storage_prefix}}, the theme, {{site_mark}} (the mark's picture, or nothing),
// {{site_head}} (link-preview words, head links), {{site_look_css}} (the theme's tokens) and {{site_policy_note}} (links to its own policies).
const { settings } = readSettings();
const { site } = settings;

// An OAuth client metadata document is part of sign-in. Keep the exact public client ID used by existing sessions.
const clientDocuments = new Map();
const metadata = settings.oauth_client_documents ?? {};
if (typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('settings.oauth_client_documents must be an object of public client documents');
for (const [path, document] of Object.entries(metadata)) {
  if (!/^\/(?:[A-Za-z0-9_:-]+\/)*[A-Za-z0-9_-]+\.json$/.test(path) ||
      !document || typeof document !== 'object' || Array.isArray(document) ||
      document.client_id !== new URL(path, settings.base_url).href) {
    throw new Error(`settings.oauth_client_documents: ${path} must name its exact public client ID`);
  }
  clientDocuments.set(path, JSON.stringify(document));
}
const escapedText = text => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const attribute = values => Object.entries(values).filter(([, value]) => value != null).map(([key, value]) => ` ${key}="${escapedText(value)}"`).join('');
const meta = (key, value, kind = 'name') => `<meta ${kind}="${key}" content="${escapedText(value)}"/>`;
const headOf = () => [
  ...(site.share ? [meta('og:type', 'website', 'property'), meta('og:site_name', site.name, 'property'), meta('og:title', site.share.title, 'property'),
    meta('og:description', site.share.description, 'property'), meta('twitter:card', 'summary'), meta('twitter:title', site.share.title), meta('twitter:description', site.share.description)] : []),
  ...site.links.map(link => `<link${attribute(link)}/>`),
].join('');
const markOf = () => (site.mark_svg ? `<img class="page-mark" src="${table.assets_path}mark.svg" alt="${escapedText(site.name)}" width="64" height="64" decoding="async"/>` : '');
// A policy page (routes.json `policy`) is the site's own words, settings.site.policy[name]: a title, a description and sections
// of heading and body. Each body is paragraphs split by a blank line. A site without those words gets no such page or link.
const policyOf = name => {
  const policy = site.policy?.[name];
  return policy && typeof policy.title === 'string' && typeof policy.description === 'string' && Array.isArray(policy.sections) ? policy : null;
};
const policyNote = () => {
  const terms = policyOf('terms') ? '<a class="page-prompt-link" href="/terms">Terms</a>' : '';
  const privacy = policyOf('privacy') ? '<a class="page-prompt-link" href="/privacy">What we keep</a>' : '';
  if (!terms && !privacy) return '';
  const words = terms ? `By continuing you agree to the ${terms}${privacy ? ` and ${privacy}` : ''}.` : privacy;
  return `<p class="page-prompt">${words}</p>`;
};
const values = {
  minutes: String(settings.email_code.expires_in_seconds / 60),
  name: escapedText(site.name), cli: escapedText(site.cli), storage_prefix: escapedText(site.storage_prefix),
  theme: escapedText(site.theme.data_theme), scheme: escapedText(site.theme.scheme), theme_color: escapedText(site.theme.theme_color),
  site_mark: markOf(), site_head: headOf(), site_look_css: site.look_css, site_policy_note: policyNote(),
};
const drawn = text => text.replace(/\{\{(\w+)\}\}/g, (gap, key) => values[key] ?? gap);
const escaped = escapedText;

const policySections = policy => `<section class="page-section"><h1 class="page-heading">${escaped(policy.title)}</h1>${policy.sections.map(({ heading, body }) => `<h2 class="page-item-heading">${escaped(heading)}</h2>${String(body).split(/\n\s*\n/).map(paragraph => `<p class="page-body">${escaped(paragraph.trim())}</p>`).join('')}`).join('')}</section>`
  + '<section class="page-section page-section--fine"><div class="page-actions"><a class="page-action page-action--link" href="/sign-in">Back to sign in</a></div></section>';

/** The page for a GET of `url` as bytes, or null: the shell with the matching route's title, description and sections. */
export function pageOf(url) {
  const { pathname, searchParams } = new URL(url, 'http://page');
  const route = table.routes.find(({ path, query = {} }) => path === pathname
    && Object.entries(query).every(([key, value]) => searchParams.has(key) && (value === '*' || searchParams.get(key) === value)));
  if (!route || route.redirect) return null;
  const policy = route.policy ? policyOf(route.policy) : null;
  if (route.policy && !policy) return null;
  const title = policy ? policy.title : route.title;
  const description = policy ? policy.description : route.description;
  const sections = policy ? policySections(policy) : route.sections.map(name => readFileSync(new URL(`sections/${name}.html`, pages), 'utf8')).join('');
  const pageShell = pathname === '/account'
    ? shell.replace('</head>', `<link rel="stylesheet" href="${table.assets_path}account-buttons.css"/></head>`)
    : shell;
  return Buffer.from(drawn(pageShell.replace('{{title}}', () => escaped(title)).replace('{{description}}', () => escaped(description)).replace('{{sections}}', () => sections)));
}

/** Where a GET of `url` sends a person with no session (routes.json `signed_in`): /sign-in with the address as `next`, or null for a route anyone may open. */
export function signInFirst(url) {
  const { pathname, search } = new URL(url, 'http://page');
  const route = table.routes.find(({ path }) => path === pathname);
  return route?.signed_in === true ? `/sign-in?${new URLSearchParams({ next: pathname + search })}` : null;
}

// A signed-out page cannot load assets from an account's workspace. Publish only
// the faces the selected Screen Look stylesheet actually references.
const look = new URL('../screen-look/show/', import.meta.url);
const fontFiles = new Map();
if (site.links.some(link => link.rel === 'stylesheet' && link.href === table.assets_path + 'fonts.css')) {
  const css = readFileSync(new URL('fonts.css', look));
  fontFiles.set('fonts.css', css);
  for (const [, path] of css.toString().matchAll(/url\(['"]?(fonts\/[A-Za-z0-9_-]+\.woff2)['"]?\)/g)) {
    fontFiles.set(path, readFileSync(new URL(path, look)));
  }
}

/** An asset under assets_path, by its published name only, or null. */
export function assetOf(url) {
  const { pathname } = new URL(url, 'http://page');
  if (!pathname.startsWith(table.assets_path)) return null;
  const name = pathname.slice(table.assets_path.length);
  if (fontFiles.has(name)) return fontFiles.get(name);
  if (!/^[a-z0-9-]+\.(css|js|svg|png|json)$/.test(name)) return null;
  // The site's own pictures come from its block, never from this tool's files.
  if (name === 'mark.svg') return site.mark_svg ? Buffer.from(site.mark_svg) : null;
  if (name === 'wordmark.png') return site.wordmark_png ? Buffer.from(site.wordmark_png, 'base64') : null;
  // What a native app shows of the site before anyone signs in: its name, link-preview words, theme and mark address, so
  // the app's words and mark change with this block, never with a copy built into the app.
  if (name === 'brand.json') return Buffer.from(JSON.stringify({ name: site.name, share: site.share ?? null, theme: site.theme,
    mark: site.mark_svg ? `${table.assets_path}mark.svg` : null }));
  try { return readFileSync(new URL(`${table.assets}/${name === 'sign-in.js' ? 'sign-in.min.js' : name}`, pages)); } catch { return null; }
}

const assetType = path => (path.endsWith('.woff2') ? 'font/woff2' : path.endsWith('.css') ? 'text/css; charset=utf-8' : path.endsWith('.svg') ? 'image/svg+xml' : path.endsWith('.png') ? 'image/png'
  : path.endsWith('.json') ? 'application/json' : 'text/javascript; charset=utf-8');

/** The answer for a GET or HEAD of `url` that is a page or an asset: { status, headers, body }, or null. */
export function pageAnswer(url) {
  const { pathname } = new URL(url, 'http://page');
  const client = clientDocuments.get(pathname);
  if (client !== undefined) return { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-cache' }, body: client };
  const sent = table.routes.find(({ path, redirect }) => redirect && path === pathname);
  if (sent) return { status: 301, headers: { location: sent.redirect, 'cache-control': 'no-store' }, body: '' };
  const asset = assetOf(url);
  if (asset) return { status: 200, headers: { 'content-type': assetType(url.split('?')[0]), 'cache-control': 'no-cache' }, body: asset };
  const page = pageOf(url);
  if (page) return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...table.headers }, body: page };
  return null;
}
