// A task result's consumer value, through the same verified byte reader the shell uses. `command.json` is this
// package's public DATA (pointer grammar, folder and page size), not a person's shell settings or sign-in. Nothing
// imports command.mjs or reads a key, home folder, login, database or file outside the run's declared Files right.
import rules from './command.json' with { type: 'json' };
import { KeepRefused, readResult } from './keep-result.mjs';

// The runtime's JSON parser owns syntax and primitive source spans; this is not another JSON parser. Compare decimal
// values after removing only insignificant zeroes/exponent spelling, using BigInt for the exponent so even a legal huge
// exponent cannot round while being checked. JSON.rawJSON exists on newer Node, but downstream workflow JSON values
// do not promise raw-number carriage. Refuse a number this path would change instead of silently rounding or stringifying
// it. A runtime without reviver source spans refuses numbers explicitly; string-only task results still work there.
function decimalValue(source) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) throw new KeepRefused('The runtime did not supply an exact JSON number source.');
  const fraction = match[3] ?? '';
  const digits = (match[2] + fraction).replace(/^0+/, '').replace(/0+$/, '');
  if (!digits) return ['0', '', 0n];
  const trailing = (match[2] + fraction).replace(/0+$/, '').length;
  return [match[1], digits, BigInt(match[4] ?? '0') - BigInt(fraction.length) + BigInt(match[2].length + fraction.length - trailing)];
}
function exactNumber(_key, value, context) {
  if (typeof value !== 'number') return value;
  if (typeof context?.source !== 'string' || !Number.isFinite(value) || Object.is(value, -0)) {
    throw new KeepRefused('This task result contains a JSON number this runtime cannot carry exactly.');
  }
  const before = decimalValue(context.source), after = decimalValue(JSON.stringify(value));
  if (before.some((part, index) => part !== after[index])) {
    throw new KeepRefused('This task result contains a JSON number that would lose precision.');
  }
  return value;
}

/** Read every managed byte before decoding anything. Inline and kept JSON are parsed exactly once; valid UTF-8
 *  ordinary text stays text, including quoted JSON whose value happens to look like another managed reference.
 *  The host is the existing private-descriptor host.files transport. This function makes no writes or tells. A failed
 *  read, UTF-8 decode or authority check throws before it returns a value that a workflow could tell to its consumer. */
export async function readTaskResult({ result }, host) {
  const client = { async op(address, method, input) {
    if (address !== rules.engine.files || method !== 'read_file' || typeof host?.files !== 'function') {
      throw new KeepRefused('This run was not handed its task-result file reader.');
    }
    return host.files(method, input);
  } };
  const bytes = await readResult(client, result, rules);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new KeepRefused('The verified task result is not valid UTF-8 text.'); }
  try { return { value: JSON.parse(text, exactNumber) }; }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  return { value: text };
}
