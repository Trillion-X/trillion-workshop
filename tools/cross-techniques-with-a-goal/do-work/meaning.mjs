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

import { execFileSync } from 'node:child_process';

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
  if (!meaning?.url || !meaning?.model || !meaning?.dims || !meaning?.forms) {
    throw new Error('meaning needs { url, model, dims, forms: { query, document } }: the embedding model and how it reads a query and a document.');
  }
  const batch = meaning.batch ?? 64;
  return { meaning: meaningOf(meaning), texts: async (texts, form, slots = []) => {
    const template = meaning.forms[form];
    if (!template) throw new Error(`meaning.forms has no form "${form}"; give one with {text} where the words go.`);
    const wrapped = texts.map((text, index) => fill(template, { ...(slots[index] ?? {}), text }));
    const vectors = [];
    for (let start = 0; start < wrapped.length; start += batch) {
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

// `fallback` (optional, the same call shape) is asked once when the direct door timed out or could not be reached: the person's
// chooser of models (tool:ask-a-model) instead of a second try at the same door.
export function writer(writing, fallback = null) {
  if (!writing?.url || !writing?.model) throw new Error('writing needs { url, model }: the chat model that writes the JSON.');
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
    const text = answer.choices?.[0]?.message?.content ?? '';
    const bare = text.replace(/<think>[\s\S]*?<\/think>/g, '');
    try {
      return JSON.parse(bare.slice(bare.indexOf('{'), bare.lastIndexOf('}') + 1));
    } catch {
      throw new NotJson(`${writing.model} answered text that is not JSON: ${text.slice(0, 300)}`);
    }
  }
}
