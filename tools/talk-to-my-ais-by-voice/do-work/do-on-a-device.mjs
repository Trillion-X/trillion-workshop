// tools/talk-to-my-ais-by-voice/do-work/do-on-a-device.mjs
//
// The route a device answers by: the words someone said (in any language) to one harmless thing on that device. The words
// go to a local model with the rows of read-data/device-actions.json for the device's kind; it picks one row and its
// arguments (or none) and writes the reply in the language the person spoke. Only a row can run: the answer is checked
// against the row (the action exists for this kind, every argument is a plain string, a `must_start` holds) and the row's
// program runs without a shell. With no row, nothing runs and the reply says so. Printed on standard output: the reply.
//
//   node do-on-a-device.mjs KIND WORDS [--device '{"device":"UDID"}'] [--dry-run]
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SETTINGS = JSON.parse(readFileSync(new URL('../read-data/device-actions.json', import.meta.url), 'utf8'));

const fill = (template, values) => String(template).replace(/\{(\w+)\}/g, (_, key) => String(values[key]));
const plainString = value => typeof value === 'string' && value.length > 0 && !value.startsWith('-') && !/[\0\n]/.test(value);

export async function askModel(kind, words, rows, settings = SETTINGS) {
  const list = rows.map(row => `${row.action}: ${row.says} (args: ${row.args.join(', ') || 'none'})`).join('\n');
  const answer = await fetch(settings.model.url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: settings.model.name, stream: false, format: 'json', messages: [{ role: 'system', content: `${settings.prompt}\nActions on a ${kind}:\n${list}` }, { role: 'user', content: words }] }),
    signal: AbortSignal.timeout(settings.model.timeout_ms),
  });
  if (!answer.ok) throw new Error(`The model answered ${answer.status}.`);
  return JSON.parse((await answer.json()).message.content);
}

/** The row and the filled argv a model's plan stands for, or null when no row holds it. */
export function checkedPlan(plan, rows, device = {}) {
  const row = rows.find(one => one.action === plan?.action);
  if (!row) return null;
  const values = {};
  for (const name of row.args) {
    const value = plan.args?.[name];
    if (!plainString(value) || (row.must_start?.[name] && !value.startsWith(row.must_start[name]))) return null;
    values[name] = value;
  }
  for (const name of row.device_facts) {
    if (!plainString(device[name])) return null;
    values[name] = device[name];
  }
  return { row, program: row.program, argv: row.argv.map(part => fill(part, values)) };
}

export async function doOnADevice({ kind, words, device = {}, dryRun = false }, { ask = askModel, run = (program, argv) => execFileSync(program, argv, { stdio: 'ignore', timeout: 30000 }), settings = SETTINGS } = {}) {
  const rows = settings.actions.filter(row => row.kind === kind);
  if (!rows.length) return { reply: `No row says what a ${kind} may do.`, did: null };
  const plan = await ask(kind, words, rows, settings);
  const call = checkedPlan(plan, rows, device);
  const reply = typeof plan?.reply === 'string' && plan.reply ? plan.reply : 'I cannot do that.';
  if (!call) return { reply, did: null };
  if (!dryRun) run(call.program, call.argv);
  return { reply, did: { action: call.row.action, program: call.program, argv: call.argv, ran: !dryRun } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [kind, words, ...rest] = process.argv.slice(2);
  const at = rest.indexOf('--device');
  const answer = await doOnADevice({ kind, words, device: at >= 0 ? JSON.parse(rest[at + 1]) : {}, dryRun: rest.includes('--dry-run') });
  if (answer.did) process.stderr.write(`${JSON.stringify(answer.did)}\n`);
  process.stdout.write(`${answer.reply}\n`);
}
