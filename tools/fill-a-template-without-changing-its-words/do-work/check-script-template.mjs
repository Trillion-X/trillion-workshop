// Production completion check. The draft fill/drift commands retain their existing behavior.
import { readFileSync, realpathSync, statSync, existsSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { text } from 'node:stream/consumers';
import { makeHashCodeHexFromBytes, makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { validateReferenceAdaptationContract } from '../../check-a-port-against-its-source/do-work/validate-reference-adaptation-contract.mjs';

const IDENTITY = /^1f:[0-9a-f]{64}$/;
const LIMIT = 16 * 1024 * 1024;
export const DEFAULT_ADAPTATION = "adapt the observed format and presentation to the goal and the owner's own material and purpose";
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const present = value => typeof value === 'string' && value.trim().length > 0;

function referenceSource(input) {
  const format = input.format ?? {};
  const selected = Array.isArray(format.candidates)
    ? format.candidates.find(candidate => candidate?.format_row === format.chosen_format) : null;
  return [input.reference_video?.source, format.reference_adaptation?.source, selected?.reference].find(present) ?? null;
}

export function referenceIsPresent(input) {
  return present(referenceSource(input)) || present(input.format?.word_template)
    || input.format?.reference_adaptation?.used === true;
}

function within(folder, file, { missing = false } = {}) {
  if (!present(file)) throw new Error('Give a file path inside the granted folder.');
  const absolute = resolve(folder, file);
  let actual;
  if (existsSync(absolute)) actual = realpathSync(absolute);
  else if (missing) {
    let parent = absolute;
    while (!existsSync(parent)) {
      const next = resolve(parent, '..');
      if (next === parent) throw new Error('A declared path has no readable parent.');
      parent = next;
    }
    actual = resolve(realpathSync(parent), relative(parent, absolute));
  } else throw new Error(`A required file is missing: ${file}`);
  const remainder = relative(folder, actual);
  if (remainder === '..' || remainder.startsWith(`..${sep}`) || isAbsolute(remainder)) {
    throw new Error('A declared file is outside the granted folder; grant its actual containing folder.');
  }
  return actual;
}

function bytesIn(folder, file) {
  const actual = within(folder, file);
  const stat = statSync(actual);
  if (!stat.isFile() || stat.size > LIMIT) throw new Error('Evidence must be a regular file of at most 16 MiB.');
  const bytes = readFileSync(actual);
  if (bytes.length > LIMIT) throw new Error('Evidence grew beyond the 16 MiB limit while being read.');
  return { path: actual, bytes, identity: makeHashCodeHexFromBytes(bytes) };
}

function pinnedJson(folder, file, identity, label) {
  if (!IDENTITY.test(identity ?? '')) throw new Error(`${label} needs its current 1f: BLAKE3 identity.`);
  const read = bytesIn(folder, file);
  if (read.identity !== identity) throw new Error(`${label} changed; regenerate and recheck its current identity.`);
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read.bytes));
  if (!object(value)) throw new Error(`${label} must be a JSON object.`);
  return { ...read, value };
}

function effectiveBeats(script, rewrites) {
  if (!Array.isArray(script.beats) || !script.beats.length) throw new Error('The script needs its final beats.');
  const ids = new Set();
  const beats = script.beats.map(beat => {
    if (!object(beat) || !present(beat.id) || !present(beat.words) || ids.has(beat.id)) {
      throw new Error('Every script beat needs a unique id and nonempty words.');
    }
    ids.add(beat.id);
    return { ...beat };
  });
  if (!Array.isArray(rewrites)) throw new Error('Review rewrites must be an array.');
  const byId = new Map(beats.map(beat => [beat.id, beat]));
  const outsideScript = [];
  for (const rewrite of rewrites) {
    if (!object(rewrite) || !present(rewrite.id) || !present(rewrite.after)) {
      throw new Error('Every rewrite needs its line id and nonempty final words.');
    }
    const beat = byId.get(rewrite.id);
    // The shared word review also returns title/hook/cover rewrites. This gate owns script beats.
    if (!beat) { outsideScript.push(rewrite.id); continue; }
    if (rewrite.before !== undefined && rewrite.before !== beat.words) {
      throw new Error(`Rewrite ${rewrite.id} is stale; check its current before/after words.`);
    }
    beat.words = rewrite.after;
  }
  return { beats, outsideScript };
}

function scriptWordsWereRequested(directive) {
  // A direct request for the source's words differs from "use its rhythm and write
  // original narration". Keep clauses separate so one negation cannot erase a later
  // affirmative request. The existing contract validator still judges the whole quote.
  const clauses = directive.split(/[.!?;,]|\b(?:but|and|however|yet)\b/i);
  return clauses.some(clause => {
    if (/\b(?:do not|don't|never|without|instead of|rather than)\b/i.test(clause)) return false;
    if (/\b(?:word[ -]for[ -]word|verbatim)\b/i.test(clause)) return true;
    return /\b(?:copy|reuse|keep|preserve|retain|use)\s+(?:(?:the|his|her|their|its|all|these|those|my|our|exact|same|original|source|existing)\s+){0,5}(?:words?|wording|script|transcript|sentences?|narration)\b(?!\s+(?:structure|format|rhythm|pacing|layout|style)\b)/i.test(clause);
  });
}

function checkScope(input, evidence, folder) {
  const read = pinnedJson(folder, evidence.adaptation_contract_file, evidence.adaptation_contract_identity, 'Adaptation contract');
  const original = read.value;
  const directive = present(input.reference_video?.adaptation) ? input.reference_video.adaptation : DEFAULT_ADAPTATION;
  if (!present(referenceSource(input)) || original.directive?.quote !== directive) {
    throw new Error('missing_adaptation_scope: the contract must quote this request\'s exact adaptation directive (or its documented default).');
  }
  if (!['INSPIRATION_ONLY', 'VISUAL_REPLICA'].includes(original.mode) || scriptWordsWereRequested(directive)) {
    throw new Error('missing_adaptation_scope: this request requires a word template; a visual or inspiration label cannot waive its words.');
  }
  if (!Array.isArray(original.sources) || !original.sources.length) throw new Error('The scope contract needs pinned reference sources.');
  const reference = referenceSource(input);
  let matches = false;
  const contract = structuredClone(original);
  for (const source of contract.sources) {
    if (source.repository !== undefined || source.commit !== undefined) throw new Error('Scope evidence needs a granted local snapshot of its source.');
    const readSource = bytesIn(folder, source.path);
    if (!IDENTITY.test(source.multihash ?? '') || source.multihash !== readSource.identity) throw new Error('The scope reference changed; recheck its contract.');
    matches ||= source.url === reference || source.source === reference || source.path === reference
      || readSource.path === reference || source.multihash === reference;
    source.path = readSource.path;
  }
  if (!matches) throw new Error('missing_adaptation_scope: the contract sources do not name this supplied reference.');
  for (const target of contract.targets ?? []) target.path = within(folder, target.path, { missing: true });
  if (contract.baseline?.path) throw new Error('Scope exceptions use the existing visual/inspiration contract, not a separate source-port baseline.');
  const lock = contract.pixel_lock ?? contract.proof?.pixel_lock;
  if (lock) {
    lock.path = within(folder, lock.path);
    const lockValue = JSON.parse(bytesIn(folder, lock.path).bytes.toString('utf8'));
    // The shared validator reads the measured geometry's files. Check every one against this same grant first.
    const checkPaths = value => {
      if (Array.isArray(value)) value.forEach(checkPaths);
      else if (object(value)) for (const [key, child] of Object.entries(value)) {
        if (key === 'path' && typeof child === 'string') within(folder, child);
        else checkPaths(child);
      }
    };
    checkPaths(lockValue);
  }
  const previous = process.env.WF_WORK_PLACE;
  let verdict;
  try {
    process.env.WF_WORK_PLACE = folder;
    verdict = validateReferenceAdaptationContract(contract, { stage: 'pre-edit' });
  } finally {
    if (previous === undefined) delete process.env.WF_WORK_PLACE;
    else process.env.WF_WORK_PLACE = previous;
  }
  if (!verdict.valid || verdict.deferred?.length) {
    throw new Error(`missing_adaptation_scope: ${[...(verdict.errors ?? []), ...(verdict.deferred ?? [])].join('; ')}`);
  }
  return { scope: 'reference-scope-only', adaptation_contract_identity: read.identity,
    contract_id: verdict.id, mode: verdict.mode, word_template_required: false };
}

export function checkScriptWordTemplate(input, grantedFolder) {
  let applicable = true;
  try {
    if (!object(input) || !object(input.format) || !object(input.script)) throw new Error('Give the selected format and script objects.');
    applicable = referenceIsPresent(input);
    if (!applicable) return { passed: true, applicable: false, problems: [], evidence: { scope: 'original-work', word_template_required: false } };
    if (!present(grantedFolder) || !isAbsolute(grantedFolder) || !statSync(grantedFolder).isDirectory()) throw new Error('Grant the existing folder containing the reference evidence.');
    const folder = realpathSync(grantedFolder);
    if (input.review !== undefined && !object(input.review)) throw new Error('The review must be an object.');
    const review = input.review ?? {};
    const evidence = Object.hasOwn(review, 'word_template_evidence') ? review.word_template_evidence : input.script.word_template_evidence;
    if (!object(evidence)) throw new Error('Missing word_template_evidence: attach current template/fill identities or a source-bound adaptation-scope contract.');
    const rewrites = review.rewrites ?? input.rewrites ?? [];
    if (review.rewrites !== undefined && input.rewrites !== undefined && JSON.stringify(review.rewrites) !== JSON.stringify(input.rewrites)) {
      throw new Error('Two different rewrite lists were supplied; give the current review once.');
    }
    const effective = effectiveBeats(input.script, rewrites);
    const effectiveIdentity = makeHashCodeHexFromJson(effective.beats.map(({ id, words, word_template_dimension }) => ({ id, words, word_template_dimension })));
    if (!present(input.format.word_template) && !present(evidence.template_file)) {
      return { passed: true, applicable: true, problems: [], evidence: {
        ...checkScope(input, evidence, folder), effective_script_identity: effectiveIdentity } };
    }
    const template = pinnedJson(folder, evidence.template_file, evidence.template_identity, 'Word template');
    const filled = pinnedJson(folder, evidence.filled_piece_file, evidence.filled_piece_identity, 'Filled word-template piece');
    const selected = input.format.word_template;
    if (present(selected) && ![evidence.template_file, template.path, template.identity, template.value.piece?.id].includes(selected)) {
      throw new Error('The template evidence does not identify the selected format.word_template.');
    }
    let settingsRecord = null, registry = null;
    const extraIdentities = {};
    if (typeof template.value.registry === 'string' && template.value.registry.startsWith('setting:')) {
      const settings = pinnedJson(folder, evidence.settings_record_file, evidence.settings_record_identity, 'Template settings row');
      settingsRecord = settings.value;
      extraIdentities.settings_record_identity = settings.identity;
    } else if (template.value.registry) {
      const read = bytesIn(folder, template.value.registry);
      registry = JSON.parse(read.bytes.toString('utf8'));
      extraIdentities.registry_identity = read.identity;
    }
    const run = spawnSync('python3', ['-I', '-B', fileURLToPath(new URL('./check_script_template.py', import.meta.url))], {
      input: JSON.stringify({ template: template.value, filled: filled.value, beats: effective.beats,
        folder, registry, settings_record: settingsRecord }), encoding: 'utf8', timeout: 60000, maxBuffer: LIMIT,
    });
    if (run.error || run.status !== 0) throw new Error(`The template check did not complete: ${run.error?.message ?? run.stderr?.trim() ?? run.status}`);
    const checked = JSON.parse(run.stdout);
    if (typeof checked.passed !== 'boolean' || !Array.isArray(checked.problems)) throw new Error('The checker returned no complete verdict.');
    const sources = (checked.source_files ?? []).map(file => {
      const read = bytesIn(folder, file);
      return { path: relative(folder, read.path), identity: read.identity };
    });
    return { passed: checked.passed, applicable: true, problems: checked.problems, evidence: {
      scope: 'script-text', template_identity: template.identity, filled_piece_identity: filled.identity,
      effective_script_identity: effectiveIdentity, ...extraIdentities, sources,
      checked_dimensions: checked.checked_dimensions ?? [], outside_script_rewrites: effective.outsideScript,
      reports: checked.reports ?? null, word_template_required: true, exceptions_applied: [] } };
  } catch (error) {
    return { passed: false, applicable, problems: [String(error?.message ?? error)], evidence: null };
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${realpathSync(process.argv[1])}`).href) {
  try {
    const input = JSON.parse(await text(process.stdin));
    console.log(JSON.stringify({ result: checkScriptWordTemplate(input, process.argv[2]) }));
  } catch (error) {
    console.log(JSON.stringify({ result: { passed: false, applicable: true, problems: [String(error?.message ?? error)], evidence: null } }));
  }
}
