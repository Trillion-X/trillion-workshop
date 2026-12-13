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

/** start-a-computer's prepare: the unit without `nginx_front`, with its site file added to `files`. */
export async function prepare(unit) {
  const { nginx_front: front, ...rest } = unit;
  const where = `unit ${unit.unit} nginx_front`;
  if (!front || typeof front !== 'object') throw new Error(`${where}: the unit names this prepare but gives no nginx_front`);
  const missing = FIELDS.filter(field => front[field] === undefined);
  if (missing.length) throw new Error(`${where} needs ${missing.join(', ')}`);
  if (!/^[a-z][a-z0-9_]*$/.test(front.pages_map_name)) throw new Error(`${where}: pages_map_name is an nginx variable name (small letters, digits, _)`);
  const text = fill(readFileSync(TEMPLATE, 'utf8'), { ...front, pages_map: pagesMap(screenOffers(publishedFile('tools', where))) }, where);
  const files = [...(rest.files ?? []).filter(file => file.path !== front.path), { path: front.path, mode: '0644', text, then: front.then }];
  return { unit: { ...rest, files } };
}
