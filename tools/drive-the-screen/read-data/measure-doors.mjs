// Which door into a running app is the cheapest that works: probes each door in read-data/doors.json for one app, in order,
// with counts and milliseconds only (no text is read out of the app), and says `use`. Run: node measure-doors.mjs "App Name" ...
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { screenSettings, driverProgram } from './drive-the-screen.mjs';
import { lookAtADevice } from '../../look-at-screen/do-work/look-at-screen.mjs';

export const doors = JSON.parse(readFileSync(new URL('./doors.json', import.meta.url), 'utf8'));

const timed = async probe => {
  const t = performance.now();
  let value; let error;
  try { value = await probe(); } catch (e) { error = String(e.message || e).slice(0, 160); }
  return { ms: Math.round(performance.now() - t), ...(error ? { error } : value) };
};
const info = (app, key) => { try { return execFileSync('/usr/bin/defaults', ['read', `${app}/Contents/Info`, key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
const pathOf = name => (execFileSync('/bin/ps', ['-axo', 'comm'], { encoding: 'utf8' }).split('\n').find(l => l.endsWith(`.app/Contents/MacOS/${name}`)) ?? `/Applications/${name}.app/Contents/MacOS/${name}`).replace(/\/Contents\/MacOS\/.*$/, '');

/** One probe per door, each answering { ready, ...counts }. */
export const probes = {
  api: async ({ app }) => ({ ready: info(app, 'NSAppleScriptEnabled') === '1' || info(app, 'OSAScriptingDefinition') !== null }),
  web: async ({ app, name }) => {
    const frameworks = existsSync(`${app}/Contents/Frameworks`) ? readdirSync(`${app}/Contents/Frameworks`) : [];
    const webApp = frameworks.some(f => /Electron Framework|Chromium Embedded|Chromium Framework|Arc Framework/i.test(f)) || name === 'Arc';
    const port = execFileSync('/bin/ps', ['-axo', 'args'], { encoding: 'utf8' }).split('\n').some(l => l.includes(name) && l.includes('--remote-debugging-port'));
    return { ready: webApp && port, web_app: webApp, debug_port_open: port };
  },
  accessibility: async ({ name, program, limits }) => {
    const facts = await program({ command: 'read', app: name, max_nodes: 0 });
    const full = await program({ command: 'read', pid: facts.app.pid, max_nodes: limits.max_nodes, max_depth: limits.max_depth });
    return { ready: true, nodes: full.elements?.length ?? 0, truncated: full.truncated === true };
  },
  pixels: async () => { const still = await lookAtADevice({ device: { kind: 'mac' }, sense: 'screen' }); return { ready: Boolean(still.picture), bytes: still.picture?.base64?.length ?? 0 }; },
};

export async function measureDoors(name, { settings = screenSettings(), program = driverProgram(settings), run = probes, where = pathOf } = {}) {
  const context = { name, app: where(name), program, limits: settings.limits };
  const row = { app: name, doors: {} };
  for (const door of doors.order) {
    row.doors[door] = await timed(() => run[door](context));
    const d = row.doors[door];
    const within = doors.max_ms[door] === undefined || d.ms <= doors.max_ms[door];
    if (row.use === undefined && d.ready === true && within) row.use = door;
  }
  return row;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rows = [];
  for (const name of process.argv.slice(2)) rows.push(await measureDoors(name));
  console.log(JSON.stringify(rows));
}
