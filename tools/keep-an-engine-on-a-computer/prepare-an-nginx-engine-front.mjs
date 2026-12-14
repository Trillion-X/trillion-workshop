// tools/keep-an-engine-on-a-computer/prepare-an-nginx-engine-front.mjs
//
// An nginx front door for one engine door, as a computer row's unit names it (`nginx_front`): the site file that sends a name's
// sign-in paths to its sign-in, its engine paths (tool pages, /mcp, /call, file bytes) to the engine with the person's pass, and
// each screen's own address to the tool page that draws it. start-a-computer hands a unit that names this file as its `prepare`
// here before it renders (render-what-a-computer-runs.mjs withPrepared), and gets the unit back with the site file among its
// `files`.
//
// The addresses come from the screen offers themselves, read from the Workshop the apply runs at every apply: each offer whose
// `screen.page` is a tool page (/pages/tool:<id>/<file>) is answered at each of its surface's `route_paths` exactly and under its
// `route_prefix`. So a new screen offer is reached at its address with no edit of any row or site file, and no list of
// addresses is kept anywhere else (Dec 13 2026, D2 of the one-way-in plan: the map first typed into the site file was a second
// source beside the offers). One address two offers name for different pages is refused before anything is written.
//
// The unit's `nginx_front`:
//   path            where the site file is written (an nginx conf.d file)
//   server_name     the name it answers
//   sign_in         host:port of the sign-in's pages and /api/auth
//   session_pass    host:port/path of the sign-in's inner listener that turns a session cookie into the person's pass
//   engine          host:port of the engine's door
//   pages_map_name  the nginx variable the address map sets, unique among the computer's sites (letters, digits, _)
//   then            the commands that check and load the site file once written (nginx -t, then a reload)
//   workspace       (optional) a signed-in app this name serves from files on the computer: { root, index, screens, files }.
//                   / answers `index` from `root` with a session, and sends a person with none to /sign-in and back; each
//                   `screens` address (and the same address with a trailing /) sends the browser to /?screen=<name>, its query
//                   kept; each `files` entry serves the files whose path matches `match` from `root` ({ gzip: true } for files
//                   kept pre-compressed, `type` for a type nginx does not know). Without it, / is the person's account page.
//   screen_proxies  (optional) [{ prefix, to, frame }]: each prefix goes to the program at host:port/path `to` with the person's
//                   pass, streamed (a video player's range reads), framed by the same site only when `frame` is SAMEORIGIN.
// Why (Dec 13 2026): the first template answered / with /account and nothing else, so applying it to a name that already served an app
// would have taken away the workspace, /review, /prompt and the review player the typed site file served; the row now names them
// and the template draws them, so one site file holds the engine door, the offers' pages and the app the name already served.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fill } from '../start-a-computer/do-work/fill-fields.mjs';
import { publishedFile } from '../start-a-computer/do-work/render-what-a-computer-runs.mjs';

const TEMPLATE = new URL('./nginx-engine-front.conf', import.meta.url);
const TOOL_PAGE = /^\/pages\/tool:[a-z0-9-]+\/[A-Za-z0-9._/-]+$/;
const ADDRESS = /^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?$/;
const FIELDS = ['path', 'server_name', 'sign_in', 'session_pass', 'engine', 'pages_map_name', 'then'];

/** A path as an nginx regular expression that matches it literally: an address holds only letters, digits and . _ ~ - /, of
 *  which only the dot means anything in a regular expression. */
const literal = path => path.replace(/\./g, '\\.');

/** Every screen offer of the tools under `tools` that names a tool page, as { offer, page, exact, prefix }. */
export function screenOffers(tools) {
  const found = [];
  for (const tool of readdirSync(tools).sort()) {
    const part = join(tools, tool, 'part.json');
    if (!existsSync(part)) continue;
    for (const offer of JSON.parse(readFileSync(part, 'utf8')).offers ?? []) {
      const page = offer?.screen?.page;
      if (typeof page !== 'string') continue;
      const where = `${tool} offer ${offer.id}`;
      if (!TOOL_PAGE.test(page)) throw new Error(`${where}: screen.page ${JSON.stringify(page)} is not a tool page (/pages/tool:<id>/<file>)`);
      const surface = offer.screen.surface ?? {};
      const exact = surface.route_paths ?? [], prefix = surface.route_prefix ?? null;
      for (const address of [...exact, ...(prefix ? [prefix] : [])]) {
        if (typeof address !== 'string' || !ADDRESS.test(address)) throw new Error(`${where}: ${JSON.stringify(address)} is not an address path`);
      }
      found.push({ offer: offer.id, page, exact, prefix });
    }
  }
  return found;
}

/** The map lines: each exact address, then each prefix, as `~^<regex> <page>;`, one address one page. */
export function pagesMap(offers) {
  const pageOf = new Map(), lines = [];
  const add = (address, regex, page, offer) => {
    const kept = pageOf.get(address);
    if (kept && kept.page !== page) throw new Error(`${address} is named by ${kept.offer} (${kept.page}) and ${offer} (${page}); one address draws one page`);
    if (kept) return;
    pageOf.set(address, { page, offer });
    lines.push(`  ~^${regex} ${page};`);
  };
  for (const { offer, page, exact } of offers) for (const address of exact) add(address, `${literal(address)}$`, page, offer);
  for (const { offer, page, prefix } of offers) if (prefix) add(`${prefix}*`, literal(prefix.endsWith('/') ? prefix : `${prefix}/`), page, offer);
  return lines.join('\n');
}

const HOST_PATH = /^[A-Za-z0-9.-]+:[0-9]{1,5}(?:\/[A-Za-z0-9._~\/-]*)?$/;
const FOLDER = /^\/[A-Za-z0-9._\/-]+$/;
const SCREEN = /^[a-z][a-z0-9-]*$/;
// A file pattern is an nginx regular expression anchored at both ends, with no space, quote, brace or ; that could end the line.
const FILE_MATCH = /^\^\/[^\s"'{};]+\$$/;
const MIME = /^[a-z]+\/[a-z0-9.+-]+ [a-z0-9]+$/;

const block = lines => lines.map(line => `  ${line}`.trimEnd()).join('\n');
const sessionHeaders = [
  'proxy_http_version 1.1;', 'proxy_set_header Host $host;', 'proxy_set_header X-Forwarded-Proto https;',
  'proxy_set_header Authorization $pass;', 'proxy_set_header Cookie "";', 'proxy_set_header Connection "";',
];

/** The routes at / and the app's own addresses, from the unit's `workspace` and `screen_proxies`. */
export function rootRoutes(front, where) {
  const { workspace, screen_proxies: proxies = [] } = front;
  const lines = [];
  if (!Array.isArray(proxies)) throw new Error(`${where}: screen_proxies is a list`);
  for (const proxy of proxies) {
    if (typeof proxy?.prefix !== 'string' || !ADDRESS.test(proxy.prefix) || !proxy.prefix.endsWith('/')) throw new Error(`${where}: a screen proxy prefix is an address path ending in /`);
    if (typeof proxy.to !== 'string' || !HOST_PATH.test(proxy.to)) throw new Error(`${where}: screen proxy ${proxy.prefix} goes to host:port/path`);
    if (proxy.frame !== undefined && proxy.frame !== 'SAMEORIGIN') throw new Error(`${where}: screen proxy ${proxy.prefix} frame is SAMEORIGIN or left out`);
    lines.push(`location ^~ ${proxy.prefix} {`, '  auth_request /_session_pass;', '  auth_request_set $pass $upstream_http_authorization;',
      `  proxy_pass http://${proxy.to};`, ...sessionHeaders.map(line => `  ${line}`), '  proxy_buffering off;', '  proxy_request_buffering off;',
      '  proxy_read_timeout 3600s;', '  proxy_send_timeout 3600s;', ...(proxy.frame ? [`  add_header X-Frame-Options ${proxy.frame} always;`] : []), '}');
  }
  if (workspace === undefined) {
    lines.push('# The root is the person\'s account page: signed out, the sign-in sends them to /sign-in and back.', 'location = / {', '  return 302 /account;', '}');
    return block(lines);
  }
  const { root, index, screens = {}, files = [] } = workspace ?? {};
  if (typeof root !== 'string' || !FOLDER.test(root)) throw new Error(`${where}: workspace root is a folder path`);
  if (typeof index !== 'string' || !ADDRESS.test(index)) throw new Error(`${where}: workspace index is a file path under the root`);
  if (!screens || typeof screens !== 'object' || Array.isArray(screens)) throw new Error(`${where}: workspace screens maps an address to a screen name`);
  if (!Array.isArray(files)) throw new Error(`${where}: workspace files is a list`);
  lines.push('# The page owns its tabs: each old address enters its screen, its query kept.');
  for (const [address, name] of Object.entries(screens)) {
    if (!ADDRESS.test(address) || address.endsWith('/')) throw new Error(`${where}: workspace screen ${JSON.stringify(address)} is an address path`);
    if (typeof name !== 'string' || !SCREEN.test(name)) throw new Error(`${where}: workspace screen ${address} names a screen (small letters, digits, -)`);
    for (const at of [address, `${address}/`]) lines.push(`location = ${at} { if ($args = "") { return 302 /?screen=${name}; } return 302 /?screen=${name}&$args; }`);
  }
  lines.push(`root ${root};`, 'location = / {', '  auth_request /_session_pass;', '  error_page 401 = @workspace_sign_in;', `  try_files ${index} =404;`,
    '  add_header Cache-Control "private, no-store";', '  add_header X-Frame-Options DENY always;', '}',
    'location @workspace_sign_in {', '  content_by_lua_block {', '    return ngx.redirect("/sign-in?next=" .. ngx.escape_uri(ngx.var.request_uri), 302)', '  }', '}');
  for (const file of files) {
    if (typeof file?.match !== 'string' || !FILE_MATCH.test(file.match)) throw new Error(`${where}: a workspace file match is an anchored path pattern (^/...$)`);
    if (file.type !== undefined && (typeof file.type !== 'string' || !MIME.test(file.type))) throw new Error(`${where}: workspace file ${file.match} type is "<media type> <extension>"`);
    lines.push(`location ~ ${file.match} {`, ...(file.type ? [`  types { ${file.type}; }`] : []),
      ...(file.gzip ? ['  gzip_static always;', '  gunzip on;', '  add_header Cache-Control no-cache;'] : ['  try_files $uri =404;']), '}');
  }
  return block(lines);
}

/** start-a-computer's prepare: the unit without `nginx_front`, with its site file added to `files`. */
export async function prepare(unit) {
  const { nginx_front: front, ...rest } = unit;
  const where = `unit ${unit.unit} nginx_front`;
  if (!front || typeof front !== 'object') throw new Error(`${where}: the unit names this prepare but gives no nginx_front`);
  const missing = FIELDS.filter(field => front[field] === undefined);
  if (missing.length) throw new Error(`${where} needs ${missing.join(', ')}`);
  if (!/^[a-z][a-z0-9_]*$/.test(front.pages_map_name)) throw new Error(`${where}: pages_map_name is an nginx variable name (small letters, digits, _)`);
  const text = fill(readFileSync(TEMPLATE, 'utf8'), { ...front, pages_map: pagesMap(screenOffers(publishedFile('tools', where))), root_routes: rootRoutes(front, where) }, where);
  const files = [...(rest.files ?? []).filter(file => file.path !== front.path), { path: front.path, mode: '0644', text, then: front.then }];
  return { unit: { ...rest, files } };
}
