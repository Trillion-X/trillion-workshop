// tools/cross-techniques-with-a-goal/do-work/meaning.mjs
//
// Purpose
//   The two model calls every step of this folder makes, and the one comparison: `embedder` turns texts into unit
//   vectors (closeness in meaning), `writer` asks a chat model for JSON that a schema shapes, and `cosine` compares
//   two vectors. Both speak the OpenAI-compatible HTTP shape (`/embeddings`, `/chat/completions`), which a model on
//   the person's own computer (Ollama, llama.cpp, LM Studio) and rented runtimes all serve, so no provider is named.
//
// Non-negotiable invariants
//   1. A model is DATA the caller hands in: `{ url, model }`, where url is the OpenAI-compatible base ending before
//      `/embeddings` or `/chat/completions`. A caller that needs a key names the held key (`key_name`) and the program
//      that reads one held value by name from the person's vault (`key_reader`: its argv, run as `<argv> read <name>`,
//      the value on its standard output); the value is read at call time into this process only, never from an
//      environment variable, an argument, a file or a log, and never travels in a request (Dec 2 2026: a key read
//      from an environment variable is refused by name). A writing model may name `body`, more request fields
//      its server reads (for example `{ chat_template_kwargs: { enable_thinking: false } }`).
//      A model may instead be named by a job: `{ job, model?, dims, forms }` (no url). The call then runs tool:ask-a-model's own code on
//      this computer, directly, from this folder's own tree and no other (a program, a tree, a port or a held key's name is never in
//      a call's input: they come from this computer, see `askOnce`),
//      the one road (its chooser weighs the answerer rows; a limit or a refusal moves to the next), so the recipe names the job and
//      no model or address; `model` then only names which vectors these are (a vector is compared only with one of the same model).
//      Every call, by door or by road, has a time limit (`timeout_ms`) and one more try.
//   2. Every vector leaves `embedder` cut to `dims` (Matryoshka models keep meaning in their leading dimensions) and
//      scaled to unit length, so `cosine` of two of them is their dot product. Vectors made by different models, dims
//      or forms are never compared: `sameMeaning` says whether two vector owners match.
//   3. Texts are wrapped in the model's own form before embedding (`forms.query`, `forms.document`; `{text}` and
//      `{title}` are the slots), because an embedding model reads a query and a document differently.
//   4. `writer` asks for one JSON object shaped by a JSON Schema, at temperature 0 and a fixed seed (none when the
//      writing names `seed: null`, because a server that batches requests together batches only unseeded ones), and
//      returns it parsed. A server that cannot hold the answer to the schema may wrap the object in a thinking block
//      or a code fence; the object between them is read. Text with no object that parses is an error that says which
//      model answered what.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const trimSlash = url => url.replace(/\/+$/, '');

const held = new Map();
/** The held value named by model.key_name, read once per process through model.key_reader. */
export function keyOf(model, read = (argv, name) => execFileSync(argv[0], [...argv.slice(1), 'read', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) {
  if (model.key_env) throw new Error(`The model at ${model.url} names key_env: a key is never read from an environment variable. Name the held key (key_name) and the vault reader (key_reader) instead.`);
  if (!model.key_name) return undefined;
  if (!Array.isArray(model.key_reader) || !model.key_reader.length) throw new Error(`The model at ${model.url} names the held key ${model.key_name} but no key_reader (the argv of the program that reads a held value by name).`);
  if (!held.has(model.key_name)) {
    let value = '';
    try { value = String(read(model.key_reader, model.key_name)).trim(); } catch { value = ''; }
    if (!value) throw new Error(`The held key ${model.key_name} could not be read with ${model.key_reader[0]} (the vault gave no value).`);
    held.set(model.key_name, value);
  }
  return held.get(model.key_name);
}

const headers = model => {
  const key = keyOf(model);
  return { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) };
};

async function post(model, path, body) {
  const url = `${trimSlash(model.url)}${path}`;
  // Every call has a time limit (model.timeout_ms, default 120 s) over the answer and its body, and a call that timed out or
  // could not reach the model is asked once more; a door that never answers fails that one call, never the whole step
  // (Dec 3 2026: cross-the-library sat 28 minutes at 0% CPU on four :8317 connections that never answered).
  const limit = Number.isInteger(model.timeout_ms) && model.timeout_ms > 0 ? model.timeout_ms : 120_000;
  let last;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response, text;
    try {
      response = await fetch(url, { method: 'POST', headers: headers(model), body: JSON.stringify(body), signal: AbortSignal.timeout(limit) });
      text = await response.text();
    } catch (error) {
      last = error.name === 'TimeoutError' || error.name === 'AbortError'
        ? new Error(`The model at ${url} did not answer in ${limit} ms.`)
        : new Error(`Could not reach the model at ${url} (${error.cause?.code ?? error.message}). Start the model server, or give another url.`);
      continue;
    }
    if (!response.ok) throw new Error(`The model at ${url} answered ${response.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  }
  throw last;
}

// A model named by a job (no url) is reached through tool:ask-a-model, the one road: the chooser weighs the answerer rows, a limit or a
// refusal moves to the next, and the run names a job, never a model or an address. One call runs the road tool directly (askOnce); it has a
// time limit (model.timeout_ms, default 180 s) and is asked once more when it timed out or the road says it may be asked again.
async function road(model, input) {
  const limit = Number.isInteger(model.timeout_ms) && model.timeout_ms > 0 ? model.timeout_ms : 180_000;
  const ask = { job: model.job, ...input };
  let last;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const out = await askOnce(ask, limit);
    if (out.refused) throw new Error(`The road was refused: ${out.refused}`);
    if (out.timedOut) { last = new Error(`The road did not answer in ${limit} ms.`); continue; }
    const at = out.stdout.indexOf('{');
    let answered;
    try { answered = JSON.parse(out.stdout.slice(at)); } catch { throw new Error(`The road (tool:ask-a-model) answered nothing readable: ${(out.stderr || out.stdout || String(out.error)).slice(0, 300)}`); }
    const result = answered.result ?? answered;
    if (result.error || answered.exit_code) {
      last = new Error(`The road did not answer: ${String(result.error ?? answered.error ?? 'refused').slice(0, 300)}`);
      if (result.retryable) continue;
      throw last;
    }
    return result;
  }
  throw last;
}
// The code is on this computer, so it runs here, directly, from this folder's own tree: the neighbour tools/models-on-this-computer and
// tools/workflows, and no other tree. A program is never a call's input (a remote caller could make the engine run any command), so
// nothing the call carries names a program, a tree, a port or a held key: the local doors' ports come from the computer's sealed
// declaration (an app's Contents/Resources/computer-reader.json under /Applications, or the file COMPUTER_READER names), the held keys' names
// and descriptors from the road tool's own row, and each key's value from the computer's vault reader, the one program the setting
// the computer's settings name (`held_value_reader` in the settings file of tools/run-sql-in-my-database, the one declared place: a JSON list, the
// program and its leading words), by name, written to that descriptor only. With no held_value_reader there the call is refused by that name;
// no environment variable (HOME included) is read and nothing is searched for.
const tree = fileURLToPath(new URL('../../', import.meta.url));
function computerPorts(environment = process.env) {
  const files = environment.COMPUTER_READER ? [environment.COMPUTER_READER]
    : (existsSync('/Applications') ? readdirSync('/Applications').filter(name => name.endsWith('.app')).map(name => join('/Applications', name, 'Contents/Resources/computer-reader.json')) : []);
  for (const file of files) {
    try {
      const ports = JSON.parse(readFileSync(file, 'utf8')).local_runtime?.computer?.report?.local_ports;
      if (ports && typeof ports === 'object') return ports;
    } catch { /* not this app's declaration */ }
  }
  return {};
}
function heldKeys() {
  try {
    const records = JSON.parse(readFileSync(join(tree, 'models-on-this-computer/what-this-tool-does-and-how-to-run-it.json'), 'utf8')).records;
    const row = records.find(record => record.payload?.id === 'tool:ask-a-model');
    return (row?.payload?.invoke?.key ?? []).map(key => ({ name: key.secret_name, fd: key.fd }));
  } catch { return []; }
}
const SETTINGS_FILE = '.config/run-sql-in-my-database/settings.json';
// The OS account's own home (its passwd entry), never $HOME: a step's run folder may set HOME to anything.
export function vaultReader(home = userInfo().homedir) {
  const file = join(home, SETTINGS_FILE);
  let words;
  try { words = JSON.parse(readFileSync(file, 'utf8')).held_value_reader; } catch { words = undefined; }
  if (!Array.isArray(words) || !words.length || !words.every(word => typeof word === 'string' && word)) {
    throw new Error(`held_value_reader is not set in ${file}: name the vault reader (a JSON list: the program and its leading words; it answers \`read NAME\` with a held value) to reach a route that needs a held key.`);
  }
  return words;
}
function heldValue(name) {
  const [program, ...head] = vaultReader();
  const value = execFileSync(program, [...head, 'read', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (!value) throw new Error(`The held key ${name} could not be read (the vault gave no value).`);
  return value;
}
function askOnce(ask, limit) {
  const keys = heldKeys();
  if (keys.length) { try { vaultReader(); } catch (error) { return Promise.resolve({ stdout: '', stderr: '', refused: String(error.message) }); } }
  const stdio = ['pipe', 'pipe', 'pipe'];
  for (let fd = 3; fd <= Math.max(2, ...keys.map(key => key.fd)); fd += 1) stdio[fd] = keys.some(key => key.fd === fd) ? 'pipe' : 'ignore';
  return new Promise(resolve => {
    let child, stdout = '', stderr = '', timedOut = false;
    try { child = spawn(process.execPath, [join(tree, 'workflows/do-work/run-a-function.mjs'), join(tree, 'models-on-this-computer/read-data/models-on-this-computer.mjs'), 'ask'], { stdio }); } catch (error) { return resolve({ error, stdout, stderr }); }
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, limit);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); resolve({ error, stdout, stderr, timedOut }); });
    child.on('close', () => { clearTimeout(timer); resolve({ stdout, stderr, timedOut }); });
    for (const key of keys) {
      child.stdio[key.fd].on('error', () => {});
      try { child.stdio[key.fd].end(heldValue(key.name)); } catch (error) { child.stdio[key.fd].end(); stderr += String(error.message); }
    }
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ input: ask, local_ports: computerPorts() }));
  });
}
const viaRoad = model => !model.url && Boolean(model.job);

export const fill = (form, slots) => form.replace(/\{(\w+)\}/g, (_, name) => slots[name] ?? 'none');

export const unit = (vector, dims = vector.length) => {
  const cut = vector.slice(0, dims);
  const length = Math.sqrt(cut.reduce((sum, value) => sum + value * value, 0)) || 1;
  return cut.map(value => value / length);
};

// Unit vectors: the dot product is the cosine.
export const cosine = (a, b) => {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return dot;
};

// Rounded for storage as DATA: four decimals keep every cosine within 0.001 of the exact one.
export const kept = vector => vector.map(value => Math.round(value * 1e4) / 1e4);

// What a vector was made by: the model, the dims it was cut to and the forms texts were wrapped in.
export const meaningOf = meaning => ({ model: meaning.model, dims: meaning.dims, forms: meaning.forms });
// Forms are compared by name and text, never by key order: a vocabulary read back from jsonb rows keeps its keys in
// jsonb's order, not the order they were written in.
const formsKey = forms => JSON.stringify(Object.entries(forms ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
export const sameMeaning = (one, other) => Boolean(one && other) && one.model === other.model && one.dims === other.dims
  && formsKey(one.forms) === formsKey(other.forms);

// (meaning) -> { meaning: { model, dims }, texts: async (texts, form, slots?) -> unit vectors }. `form` is a key of
// meaning.forms; each text fills {text}, and slots[i] fills the other slots of text i.
export function embedder(meaning) {
  if (!((meaning?.url && meaning?.model) || meaning?.job) || !meaning?.dims || !meaning?.forms) {
    throw new Error('meaning needs { job | url and model, dims, forms: { query, document } }: the embedding job (or model) and how it reads a query and a document.');
  }
  const batch = meaning.batch ?? 64;
  return { meaning: meaningOf(meaning), texts: async (texts, form, slots = []) => {
    const template = meaning.forms[form];
    if (!template) throw new Error(`meaning.forms has no form "${form}"; give one with {text} where the words go.`);
    const wrapped = texts.map((text, index) => fill(template, { ...(slots[index] ?? {}), text }));
    const vectors = [];
    for (let start = 0; start < wrapped.length; start += batch) {
      if (viaRoad(meaning)) {
        const answer = await road(meaning, { texts: wrapped.slice(start, start + batch) });
        if (!Array.isArray(answer.vectors)) throw new Error('The road answered no vectors.');
        vectors.push(...answer.vectors.map(vector => unit(vector, meaning.dims)));
        continue;
      }
      const answer = await post(meaning, '/embeddings', { model: meaning.model, input: wrapped.slice(start, start + batch) });
      const data = [...answer.data].sort((a, b) => a.index - b.index);
      vectors.push(...data.map(item => unit(item.embedding, meaning.dims)));
    }
    return vectors;
  } };
}

// (writing) -> async ({ system, examples?, user, schema, name }) -> the parsed JSON object the schema shapes. Each
// example { user, answer } becomes a worked turn before the real one; user and answer may be JSON values.
const said = value => (typeof value === 'string' ? value : JSON.stringify(value));
// A writer's answer that holds no JSON object: the model answered, but not in the shape asked for. A caller that can go on
// without that one answer (a judge that may leave a term undecided) tells it from a failure to reach the model.
export class NotJson extends Error {}

// The first complete JSON object in a model's text: the text before it (a preface, a ``` fence) and after it (a note, a second object)
// is not part of the answer. Scanned brace by brace with strings and escapes skipped, so a '{' or '}' inside a string or after the
// object changes nothing; an object that does not parse is passed over for the next '{'. undefined when the text holds none.
// Why (Dec 4 2026, run 1796402366 cross-for-idea): the old reader parsed from the first '{' to the LAST '}', so any brace after the
// object made a whole answer "not JSON", and the error kept only its first 300 characters, so nobody could see why.
export function firstJsonObject(text) {
  const bare = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/g, '');
  for (let start = bare.indexOf('{'); start !== -1; start = bare.indexOf('{', start + 1)) {
    let depth = 0, inString = false, escaped = false;
    for (let at = start; at < bare.length; at += 1) {
      const c = bare[at];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{') depth += 1;
      else if (c === '}' && --depth === 0) {
        try { return JSON.parse(bare.slice(start, at + 1)); } catch { break; }
      }
    }
  }
  return undefined;
}

// A writer's answer that holds no JSON object is kept whole, so its reason can be read: in the run's own folder when a workflow
// run started this (WF_RUN, as model-answers/<time>-<who>.txt), else in the error itself. The error names where.
export function notJson(who, text) {
  const words = String(text ?? '');
  let kept = null;
  try {
    const run = process.env.WF_RUN;
    if (run && statSync(run).isDirectory()) {
      const folder = join(run, 'model-answers');
      mkdirSync(folder, { recursive: true });
      kept = join(folder, `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(who).replace(/[^A-Za-z0-9._-]+/g, '-')}.txt`);
      writeFileSync(kept, words);
    }
  } catch { kept = null; }
  return new NotJson(`${who} answered text that is not JSON (${words.length} characters, ${kept ? `kept whole at ${kept}` : 'whole below'}): `
    + (kept ? words.slice(0, 300) : words.slice(0, 20000)));
}

// `fallback` (optional, the same call shape) is asked once when the direct door timed out or could not be reached: the person's
// chooser of models (tool:ask-a-model) instead of a second try at the same door.
export function writer(writing, fallback = null) {
  if (!((writing?.url && writing?.model) || writing?.job)) throw new Error('writing needs { job } (the road\'s job that writes the JSON) or { url, model }.');
  if (viaRoad(writing)) return async ({ system, examples = [], user, schema }) => {
    const answer = await road(writing, {
      temperature: 0,
      ...(writing.seed === null ? {} : { seed: writing.seed ?? 7 }),
      messages: [
        { role: 'system', content: `${system}\n\nAnswer with one JSON object that follows this JSON Schema, and nothing else:\n${JSON.stringify(schema)}` },
        ...examples.flatMap(example => [{ role: 'user', content: said(example.user) }, { role: 'assistant', content: said(example.answer) }]),
        { role: 'user', content: said(user) },
      ],
    });
    // An answer cut by length says so in those words, never "no JSON" (Dec 3 2026: a 4000-token cap on a Claude route that spends tokens on
    // hidden reasoning cut every answer at about 2000 characters).
    if (answer.choices?.[0]?.finish_reason === 'length') throw new Error(`The answer was cut at ${answer.usage?.completion_tokens ?? 'the job\'s most_tokens'} tokens by the job's length limit (finish_reason length); raise the job's most_tokens.`);
    const text = answer.choices?.[0]?.message?.content ?? '';
    const parsed = firstJsonObject(text);
    if (parsed === undefined) throw notJson(answer.model ?? writing.job, text);
    return parsed;
  };
  return async (call) => {
    try { return await direct(call); } catch (error) {
      if (!fallback || error instanceof NotJson || !/did not answer|Could not reach/.test(error.message)) throw error;
      return fallback(call);
    }
  };
  async function direct({ system, examples = [], user, schema, name }) {
    const answer = await post(writing, '/chat/completions', {
      model: writing.model,
      temperature: 0,
      ...(writing.seed === null ? {} : { seed: writing.seed ?? 7 }),
      ...(writing.body ?? {}),
      ...(writing.max_tokens ? { max_tokens: writing.max_tokens } : {}),
      response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } },
      messages: [
        { role: 'system', content: system },
        ...examples.flatMap(example => [{ role: 'user', content: said(example.user) }, { role: 'assistant', content: said(example.answer) }]),
        { role: 'user', content: said(user) },
      ],
    });
    // An answer cut by length says so in those words, never "no JSON" (Dec 3 2026: a 4000-token cap on a Claude route that spends tokens on
    // hidden reasoning cut every answer at about 2000 characters).
    if (answer.choices?.[0]?.finish_reason === 'length') throw new Error(`The answer was cut at ${answer.usage?.completion_tokens ?? 'the job\'s most_tokens'} tokens by the job's length limit (finish_reason length); raise the job's most_tokens.`);
    const text = answer.choices?.[0]?.message?.content ?? '';
    const parsed = firstJsonObject(text);
    if (parsed === undefined) throw notJson(writing.model, text);
    return parsed;
  }
}
