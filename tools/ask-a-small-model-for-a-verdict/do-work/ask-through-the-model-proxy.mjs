import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {optionsFor, promptFor} from './ask-through-model-response.mjs'

// tools/ask-a-small-model-for-a-verdict/do-work/ask-through-the-model-proxy.mjs
//
// Purpose
//   An adapter for a larger hosted chat model reached through the model proxy
//   already running on this Mac (the road consult-model.py uses). The question,
//   its options and its strict answer shape are the ones ask-through-model-response
//   builds (promptFor); only the road to the model differs, because that owner
//   needs the Bitfield engine to be serving and this one does not.
//
// Invariants
//   - The proxy's client key is read from the file the provider row names, held
//     in memory for the request and never written, logged or put in argv.
//   - The model, the endpoint and the reading limit are the provider row's DATA.
//   - Only the question and the supplied content are sent. Nothing about the
//     machine or the conversation goes with them.
//   - Confidence and the spread are null: a model's own number is not a measured
//     distribution. The rubric's `band_when_confidence_unknown` decides what a
//     null confidence does.

const DEFAULT_CHARACTER_LIMIT = 32000

const indentOf = line => line.length - line.trimStart().length

/** The first list item under the YAML key path `under` ("api-keys" at the top, or "access.api-keys" nested), read by
 * indentation: each path word is a `word:` line deeper than its parent and inside the parent's block. */
export function firstItemUnder(text, under) {
  const lines = text.split('\n')
  let start = 0, end = lines.length, parentIndent = -1
  for (const word of String(under).split('.')) {
    let found = -1, childIndent = null
    for (let at = start; at < end; at += 1) {
      const line = lines[at]
      if (line.trim() === '' || line.trimStart().startsWith('#')) continue
      if (indentOf(line) <= parentIndent) break
      childIndent ??= indentOf(line)
      if (indentOf(line) !== childIndent) continue
      if (line.trimStart().startsWith(`${word}:`) && line.trimStart().slice(word.length + 1).trim() === '') { found = at; break }
    }
    if (found < 0) return null
    parentIndent = indentOf(lines[found])
    start = found + 1
    end = lines.findIndex((line, at) => at > found && line.trim() !== '' && indentOf(line) <= parentIndent)
    if (end < 0) end = lines.length
  }
  const first = lines.slice(start, end).find(line => line.trim() !== '' && !line.trimStart().startsWith('#'))
  const item = first === undefined ? null : /^[ \t]*-[ \t]+(.+)$/.exec(first)
  return item ? item[1].trim().replace(/^["']|["']$/g, '') : null
}

const keyIn = settings => {
  const from = settings?.credential_from
  if (!from?.file || !from?.under) return null
  try {
    return firstItemUnder(readFileSync(String(from.file).replace(/^~(?=\/)/, homedir()), 'utf8'), from.under)
  } catch {
    // An unreadable key file is simply no credential: nothing is offered.
    return null
  }
}

/** One candidate, offered only when the key can be read and the row names a model. */
export async function candidates(settings = {}) {
  const credential = keyIn(settings)
  if (!credential || !settings.endpoint || !settings.model) return []
  return [{
    name: settings.model,
    size: 0,
    accepts_characters: Number.isInteger(settings.accepts_characters) && settings.accepts_characters > 0
      ? Math.min(settings.accepts_characters, 200000)
      : DEFAULT_CHARACTER_LIMIT,
    reach: {
      endpoint: settings.endpoint,
      model: settings.model,
      credential,
      max_tokens: Number(settings.max_tokens) > 0 ? Number(settings.max_tokens) : 2048,
      ...(Number(settings.timeout_seconds) > 0 ? {timeoutSeconds: Number(settings.timeout_seconds)} : {}),
    },
  }]
}

/** The model's text, read as the one JSON object the prompt asked for. */
export function answerOutOf(body, shape) {
  const text = body?.choices?.[0]?.message?.content
  if (typeof text !== 'string') throw new Error('model proxy returned no message text')
  const object = /\{[\s\S]*\}/.exec(text)
  let answer
  try {
    answer = JSON.parse(object ? object[0] : text).answer
  } catch {
    throw new Error('model proxy returned no JSON answer')
  }
  if (shape.kind === 'true-or-false' && typeof answer !== 'boolean') throw new Error('model proxy returned no valid boolean answer')
  if (shape.kind === 'one-of' && !optionsFor(shape).includes(answer)) throw new Error('model proxy returned no declared option')
  if (shape.kind === 'score' && (typeof answer !== 'number' || answer < 0 || answer > shape.levels.length - 1)) {
    throw new Error('model proxy returned no valid score')
  }
  return answer
}

export async function ask({candidate, question, shape, content}, post = fetch) {
  const reach = candidate?.reach
  if (!reach?.endpoint || !reach.model || !reach.credential) throw new Error('a model-proxy candidate needs an endpoint, a model and a credential')
  const reply = await post(`${reach.endpoint.replace(/\/$/, '')}/v1/chat/completions`, {
    method: 'POST',
    headers: {'content-type': 'application/json', authorization: `Bearer ${reach.credential}`},
    body: JSON.stringify({
      model: reach.model,
      max_tokens: reach.max_tokens,
      temperature: 0,
      messages: [{role: 'user', content: promptFor({question, shape, content})}],
    }),
    ...(reach.timeoutSeconds > 0 ? {signal: AbortSignal.timeout(reach.timeoutSeconds * 1000)} : {}),
  })
  if (!reply.ok) throw new Error(`the classifier answered ${reply.status}`)
  return {answer: answerOutOf(await reply.json(), shape), confidence: null, distribution: null}
}
