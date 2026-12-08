// Pure adapter for a kept appearance transformation, not a new asset store.
// Reuse the existing canonical content identity owner. Callers supply the records/file facts
// read from the owner's existing recording-facts and Files stores.
// A cache hit is only a candidate. Current use authority and independent checks still govern editing/publication.
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';

const identityPattern = /^1f:[0-9a-f]{64}$/;
const identity = (value, label) => {
  if (typeof value !== 'string' || !identityPattern.test(value)) throw new TypeError(`${label} must be an exact content identity`);
  return value;
};
const word = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} is required`);
  return value;
};
const object = (value, label) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError(`${label} must be a JSON object`);
  return value;
};
// An address must describe the same JSON after saving it in the owner's JSONB store.
// Sparse arrays, non-JSON values, and circular structures cannot be represented there.
function validateJson(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return;
  if (ancestors.has(value)) throw new TypeError('Edit parameters must not contain a cycle');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let at = 0; at < value.length; at++) {
        if (!Object.hasOwn(value, at)) throw new TypeError('Edit parameters must not contain sparse arrays');
        validateJson(value[at], ancestors);
      }
    } else {
      object(value, 'edit parameters');
      for (const item of Object.values(value)) validateJson(item, ancestors);
    }
  } finally { ancestors.delete(value); }
}
export function transformationSpec(request) {
  object(request, 'transformation request');
  const { source_identity, input_clip_identity, start_us, end_us, provider, model_revision, operation, parameters, reference_identities } = request;
  if (!Number.isSafeInteger(start_us) || !Number.isSafeInteger(end_us) || start_us < 0 || end_us <= start_us) throw new TypeError('Give the exact positive source interval in integer microseconds');
  if (!Array.isArray(reference_identities)) throw new TypeError('Give the ordered reference identities, or an empty list');
  object(parameters, 'edit parameters');
  validateJson(parameters);
  const revision = word(model_revision, 'model revision');
  // Known mutable labels are not immutable provider revisions. A caller still has to verify
  // that the provider actually returned the exact revision recorded here.
  if (/(?:^|[\/@:])(?:latest|default|stable|current|auto)$/i.test(revision.trim())) throw new TypeError('Give a fixed model revision, not a floating alias');
  const references = Array.from(reference_identities, value => identity(value, 'reference'));

  return {
    kind: 'video-transformation-spec.v1',
    source_identity: identity(source_identity, 'original source'),
    input_clip_identity: identity(input_clip_identity, 'exact provider input clip'),
    start_us, end_us,
    provider: word(provider, 'provider'), model_revision: revision,
    operation: word(operation, 'operation'), parameters: structuredClone(parameters),
    reference_identities: references,
  };
}
export function transformationAddress(request) {
  const spec = transformationSpec(request);
  const fingerprint = identity(makeHashCodeHexFromJson(spec), 'specification fingerprint');
  return { identity: spec.source_identity, fact: 'video-transformation', part: `${spec.start_us}:${spec.end_us}`, fingerprint, spec };
}
// Multiple names may point to the same Files identity; contradictory size/type facts are not reusable.
function keptVideo(files, derivative) {
  if (!Array.isArray(files)) throw new TypeError('Read the existing Files facts first');
  const matching = files.filter(file => file.identity === derivative);
  const stored = matching[0];
  if (!stored || matching.some(file => file.media_type !== 'video/mp4' || !Number.isSafeInteger(file.byte_length) || file.byte_length <= 0 || file.byte_length !== stored.byte_length)) return null;
  return stored;
}
export function findKeptTransformation(request, { records, files }) {
  const address = transformationAddress(request);
  if (!Array.isArray(records) || !Array.isArray(files)) throw new TypeError('Read the owner records and Files facts first');
  const { identity: source, fact, part, fingerprint, spec } = address;
  const found = records.filter(row => row.identity === source && row.fact === fact && row.part === part && row.fingerprint === fingerprint);
  if (!found.length) return { action: 'not-kept', address };
  if (found.length !== 1) return { action: 'review', address, reason: 'conflicting transform records; do not generate again' };
  const row = found[0].value;
  if (!row || row.state !== 'complete') return { action: 'review', address, reason: 'previous attempt is not complete; resolve its outcome before retrying' };
  try {
    if (makeHashCodeHexFromJson(transformationSpec(row.spec)) !== fingerprint) throw new Error('stored request does not match its fingerprint');
    identity(row.derivative_identity, 'derivative');
    word(row.generation_ref, 'generation receipt');
    word(row.attempt_ref, 'attempt reference');
    word(row.authorization_ref, 'processing authority evidence reference');
    word(row.spending_authority_ref, 'spending or no-charge authority evidence reference');
    const receipt = row.provider_receipt;
    if (!receipt || receipt.provider !== spec.provider || receipt.model_revision !== spec.model_revision || typeof receipt.cost_cents !== 'number' || !Number.isFinite(receipt.cost_cents) || receipt.cost_cents < 0)
      throw new Error('actual provider, model revision and cost are not confirmed');
    if ([source, spec.input_clip_identity, ...spec.reference_identities].includes(row.derivative_identity)) throw new Error('derivative is not a distinct asset');
  } catch (error) { return { action: 'review', address, reason: error.message }; }
  const stored = keptVideo(files,row.derivative_identity);
  if (!stored)
    return { action: 'review', address, reason: 'kept derivative bytes were not confirmed consistently through Files; do not generate again' };
  return { action: 'candidate', address, derivative_identity: stored.identity, bytes: stored.byte_length, generation_ref: row.generation_ref,
    requires: ['current-use-authority', 'independent-transformation-checks'] };
}

// The existing recording_facts primary key is the claim boundary, not the provider.
// Run the returned statement in the source owner's own database; a caller may submit
// a generation ONLY when its insert returns one row and current processing authority
// and spending authority have been checked independently. A replayed SQL response
// is not a fresh claim. Zero rows, a replay, or an unknown outcome means inspect the
// existing fact; never re-submit a pending or ambiguous provider request.
const claimSql = 'insert into public.recording_facts (identity,fact,part,fingerprint,value,measured_by) values ($1,$2,$3,$4,$5::jsonb,$6::jsonb) on conflict (identity,fact,part,fingerprint) do nothing returning identity,fact,part,fingerprint,value';
const completeSql = 'update public.recording_facts set value=$6::jsonb,measured_by=$7::jsonb,measured_at=now() where identity=$1 and fact=$2 and part=$3 and fingerprint=$4 and value=$5::jsonb returning identity,fact,part,fingerprint,value';
const addressParams = address => [address.identity,address.fact,address.part,address.fingerprint];

export function reserveTransformation(request, {attempt_ref, authorization_ref, spending_authority_ref, measured_by}) {
  const address = transformationAddress(request);
  const value = {state:'pending', spec:address.spec, attempt_ref:word(attempt_ref,'attempt reference'),
    authorization_ref:word(authorization_ref,'processing authority evidence reference'),
    spending_authority_ref:word(spending_authority_ref,'spending or no-charge authority evidence reference')};
  // A reference records the caller's authority check; it does not establish authority.
  object(measured_by, 'measurement owner'); validateJson(measured_by);
  return {address, value, statement:{sql:claimSql,params:[...addressParams(address),JSON.stringify(value),JSON.stringify(measured_by)]}};
}

export function completeTransformation(request, {pending, receipt, files, measured_by}) {
  const address = transformationAddress(request);
  object(pending,'pending claim'); validateJson(pending);
  object(receipt,'provider receipt');
  if (pending.state !== 'pending' || transformationAddress(pending.spec).fingerprint !== address.fingerprint)
    throw new TypeError('The pending claim does not match this exact transformation');
  word(pending.attempt_ref,'attempt reference'); word(pending.authorization_ref,'processing authority evidence reference');
  word(pending.spending_authority_ref,'spending or no-charge authority evidence reference');
  if (receipt.provider !== address.spec.provider || receipt.model_revision !== address.spec.model_revision)
    throw new TypeError('The actual provider and model revision must match the claimed specification');
  const derivative = identity(receipt.derivative_identity,'derivative');
  if ([address.identity,address.spec.input_clip_identity,...address.spec.reference_identities].includes(derivative))
    throw new TypeError('The derivative must be a distinct asset');
  if (typeof receipt.cost_cents !== 'number' || !Number.isFinite(receipt.cost_cents) || receipt.cost_cents < 0)
    throw new TypeError('Record the verified nonnegative actual cost in cents');
  if (!keptVideo(files,derivative)) throw new TypeError('Confirm the exact derivative in existing Files before completing the claim');
  const value = {...pending,state:'complete',generation_ref:word(receipt.generation_ref,'generation receipt'),
    derivative_identity:derivative,provider_receipt:{provider:receipt.provider,model_revision:receipt.model_revision,
      cost_cents:receipt.cost_cents}};
  object(measured_by,'measurement owner'); validateJson(measured_by);
  // The exact previous value is a compare-and-set: a late response cannot replace
  // a resolved claim. A missing/unknown response remains pending for reconciliation.
  return {address,value,statement:{sql:completeSql,params:[...addressParams(address),JSON.stringify(pending),JSON.stringify(value),JSON.stringify(measured_by)]}};
}
