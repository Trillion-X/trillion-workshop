// Pure adapter for a kept appearance transformation, not a new asset store.
// The caller supplies the existing content identity function (makeHashCodeHexFromJson)
// and records/file facts read from the owner's existing recording-facts and Files stores.
// A cache hit is only a candidate. Current use authority and independent checks still govern editing/publication.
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
export function transformationAddress(request, identityOf) {
  const spec = transformationSpec(request);
  if (typeof identityOf !== 'function') throw new TypeError('Supply the existing content identity function');
  const fingerprint = identity(identityOf(spec), 'specification fingerprint');
  return { identity: spec.source_identity, fact: 'video-transformation', part: `${spec.start_us}:${spec.end_us}`, fingerprint, spec };
}
export function findKeptTransformation(request, { identityOf, records, files }) {
  const address = transformationAddress(request, identityOf);
  if (!Array.isArray(records) || !Array.isArray(files)) throw new TypeError('Read the owner records and Files facts first');
  const { identity: source, fact, part, fingerprint, spec } = address;
  const found = records.filter(row => row.identity === source && row.fact === fact && row.part === part && row.fingerprint === fingerprint);
  if (!found.length) return { action: 'not-kept', address };
  if (found.length !== 1) return { action: 'review', address, reason: 'conflicting transform records; do not generate again' };
  const row = found[0].value;
  if (!row || row.state !== 'complete') return { action: 'review', address, reason: 'previous attempt is not complete; resolve its outcome before retrying' };
  try {
    if (identityOf(transformationSpec(row.spec)) !== fingerprint) throw new Error('stored request does not match its fingerprint');
    identity(row.derivative_identity, 'derivative');
    word(row.generation_ref, 'generation receipt');
    if ([source, spec.input_clip_identity, ...spec.reference_identities].includes(row.derivative_identity)) throw new Error('derivative is not a distinct asset');
  } catch (error) { return { action: 'review', address, reason: error.message }; }
  const matching = files.filter(file => file.identity === row.derivative_identity);
  const stored = matching[0];
  // More than one name can point to the same Files identity. All facts must nevertheless
  // agree on the exact byte length and type, independent of the order returned by Files.
  if (!stored || matching.some(file => file.media_type !== 'video/mp4' || !Number.isSafeInteger(file.byte_length) || file.byte_length <= 0 || file.byte_length !== stored.byte_length))
    return { action: 'review', address, reason: 'kept derivative bytes were not confirmed consistently through Files; do not generate again' };
  return { action: 'candidate', address, derivative_identity: stored.identity, bytes: stored.byte_length, generation_ref: row.generation_ref,
    requires: ['current-use-authority', 'independent-transformation-checks'] };
}
