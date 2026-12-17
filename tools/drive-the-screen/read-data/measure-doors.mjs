// The doors into a running app, cheapest first (read-data/doors.json). `measureDoors` probes each door of one app with counts
// and milliseconds only and says which to use; `readNativeApp` reads the app through the first door that is ready and answers
// what the person sees as items [{ role, name, value, frame, actionable }], the `door` that answered, `ms` and `bytes`, every
// text passed through the secret patterns first. Run: node measure-doors.mjs measure|read "App Name" ...
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { screenSettings, driverProgram, lookAtTheScreen } from './drive-the-screen.mjs';
import { secretPatterns } from '../../read-what-is-on-screen/read-data/secret-patterns.mjs';
import { lookAtADevice } from '../../look-at-screen/do-work/look-at-screen.mjs';
import { ocrPixels } from './observe-visual.mjs';

export const doors = JSON.parse(readFileSync(new URL('./doors.json', import.meta.url), 'utf8'));

const timed = async probe => {
  const t = performance.now();
  let value; let error;
  try { value = await probe(); } catch (e) { error = String(e.message || e).slice(0, 160); }
  return { ms: Math.round(performance.now() - t), ...(error ? { error } : value) };
};
const within = (promise, ms, door) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${door} did not answer within ${ms} ms`)), ms).unref())]);
const info = (app, key) => { try { return execFileSync('/usr/bin/defaults', ['read', `${app}/Contents/Info`, key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
const pathOf = name => (execFileSync('/bin/ps', ['-axo', 'comm'], { encoding: 'utf8' }).split('\n').find(l => l.endsWith(`.app/Contents/MacOS/${name}`)) ?? `/Applications/${name}.app/Contents/MacOS/${name}`).replace(/\/Contents\/MacOS\/.*$/, '');
const debugPort = name => execFileSync('/bin/ps', ['-axo', 'args'], { encoding: 'utf8' }).split('\n').map(l => (l.includes(name) ? /--remote-debugging-port=(\d+)/.exec(l)?.[1] : null)).find(Boolean) ?? null;

/** One probe per door, each answering { ready, ...counts }. */
export const probes = {
  api: async ({ name, app }) => ({ ready: doors.readers[name]?.door === 'api' || info(app, 'NSAppleScriptEnabled') === '1' || info(app, 'OSAScriptingDefinition') !== null }),
  'pwa-cdp': async ({ app, name }) => {
    const frameworks = existsSync(`${app}/Contents/Frameworks`) ? readdirSync(`${app}/Contents/Frameworks`) : [];
    const webApp = frameworks.some(f => /Electron Framework|Chromium Embedded|Chromium Framework|Arc Framework/i.test(f)) || name === 'Arc';
    const port = debugPort(name) !== null;
    return { ready: webApp && port, web_app: webApp, debug_port_open: port };
  },
  'terminal-ui': async ({ name }) => ({ ready: doors.readers[name]?.door === 'terminal-ui' }),
  accessibility: async ({ name, program, limits }) => {
    const facts = await program({ command: 'read', app: name, max_nodes: 0 });
    const full = await program({ command: 'read', pid: facts.app.pid, max_nodes: limits.max_nodes, max_depth: limits.max_depth });
    return { ready: true, nodes: full.elements?.length ?? 0, truncated: full.truncated === true };
  },
  pixels: async () => ({ ready: true }),
};

export async function measureDoors(name, { settings = screenSettings(), program = driverProgram(settings), run = probes, where = pathOf } = {}) {
  const context = { name, app: where(name), program, limits: settings.limits };
  const row = { app: name, doors: {} };
  for (const door of doors.order) {
    row.doors[door] = await timed(() => run[door](context));
    const d = row.doors[door];
    const fast = doors.max_ms[door] === undefined || d.ms <= doors.max_ms[door];
    if (row.use === undefined && d.ready === true && fast) row.use = door;
  }
  return row;
}

// ---- reading ----

const patterns = secretPatterns().flatMap(source => { try { return [source.startsWith('(?i)') ? new RegExp(source.slice(4), 'gi') : new RegExp(source, 'g')]; } catch { return []; } });
/** Text with every secret pattern painted out before it leaves this tool. */
export const maskText = text => (typeof text === 'string' ? patterns.reduce((out, pattern) => out.replace(pattern, '[masked]'), text) : text);

const item = (role, name, { value = null, frame = null, actionable = false } = {}) => ({ role, name: maskText(name), value: maskText(value), frame, actionable });
const lines = (text, limit) => String(text).split('\n').map(l => l.trimEnd()).filter(Boolean).slice(0, limit).map(l => item('text', l));
const itemsOfLook = seen => (seen.elements ?? []).map(e => item(e.role ?? 'text', e.label ?? '', {
  value: e.value ?? null, frame: Number.isFinite(e.width) ? { x: e.x, y: e.y, w: e.width, h: e.height } : null, actionable: Array.isArray(e.actions) ? e.actions.length > 0 : e.enabled === true,
}));

/** One reader per door: reads the app and answers its items, or throws. */
export const readers = {
  api: ({ name, limit }) => lines(execFileSync(doors.readers[name].program, doors.readers[name].argv, { encoding: 'utf8', timeout: doors.max_ms.api }), limit),
  'terminal-ui': ({ name, limit }) => lines(execFileSync(doors.readers[name].program, doors.readers[name].argv, { encoding: 'utf8', timeout: doors.max_ms['terminal-ui'] }), limit),
  'pwa-cdp': async ({ name, limit }) => {
    const pages = await (await fetch(`http://127.0.0.1:${debugPort(name)}/json/list`, { signal: AbortSignal.timeout(doors.max_ms['pwa-cdp']) })).json();
    return pages.filter(page => page.type === 'page').slice(0, limit).map(page => item('page', page.title ?? '', { value: page.url ?? null, actionable: true }));
  },
  accessibility: async ({ name, look, limit }) => { const seen = await look({ app: name, sources: ['ax'] }); if (seen.error) throw new Error(seen.error); return itemsOfLook(seen).slice(0, limit); },
  // One masked still of the screen, then the words in it with their places; the tree is not read, so a big tree costs nothing here.
  pixels: async ({ limit, still = lookAtADevice, ocr = ocrPixels }) => {
    const shot = await still({ device: { kind: 'mac' }, sense: 'screen' });
    if (!shot.picture) throw new Error(shot.cannot ?? shot.said ?? 'no picture');
    const seen = await ocr(Buffer.from(shot.picture.base64, 'base64'));
    const { width, height } = shot.picture;
    return (seen.lines ?? []).filter(line => line.text?.trim()).slice(0, limit).map(line => item('text', line.text.trim(), {
      frame: { x: Math.round(line.x * width), y: Math.round((1 - line.y - line.height) * height), w: Math.round(line.width * width), h: Math.round(line.height * height) },
    }));
  },
};

/** What the person sees in one app, through the cheapest door that is ready and answers within its time. */
export async function readNativeApp(name, { run = probes, read = readers, look = lookAtTheScreen, settings = screenSettings(), where = pathOf, program = driverProgram(settings) } = {}) {
  const context = { name, app: where(name), program, limits: settings.limits, look, limit: doors.max_items };
  const tried = [];
  for (const door of doors.order) {
    // The accessibility probe is the read itself, so it is not made twice.
    // A row in `readers` makes the api and terminal doors ready; accessibility and pixels are read at once, and only pwa-cdp is probed.
    const ready = door === 'accessibility' || door === 'pixels' ? { ready: true }
      : door === 'api' || door === 'terminal-ui' ? { ready: doors.readers[name]?.door === door }
        : await timed(() => run[door](context));
    if (ready.ready !== true) { tried.push({ door, ready: false }); continue; }
    const answer = await timed(async () => ({ items: await within(Promise.resolve(read[door](context)), doors.max_ms[door], door) }));
    if (answer.error) { tried.push({ door, ready: true, error: answer.error }); continue; }
    return { app: name, door, items: answer.items, ms: answer.ms, bytes: Buffer.byteLength(JSON.stringify(answer.items)), tried };
  }
  return { app: name, door: null, items: [], ms: 0, bytes: 0, tried };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, ...names] = process.argv.slice(2);
  const rows = [];
  for (const name of names) rows.push(mode === 'read' ? await readNativeApp(name) : await measureDoors(name));
  console.log(JSON.stringify(rows));
}
