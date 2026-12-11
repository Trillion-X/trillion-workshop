// Independent fixture oracle copied from the retained legacy client encoder.
// Source identity: 1f:98a4d1e4f1e3d9235b3f30f1cc2dfbf517befaca5f15174e693de8f533208821.
// The fixed [7; 32] test seed is also used by original bitfield-crypto tests.
// It is public synthetic test material, never an operator or publisher key.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

function cborLength(major, length) {
  if (!Number.isSafeInteger(length) || length < 0) throw new Error('CBOR length must be a safe non-negative integer.');
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length <= 0xff) return Buffer.from([(major << 5) | 24, length]);
  if (length <= 0xffff) {
    const bytes = Buffer.alloc(3); bytes[0] = (major << 5) | 25; bytes.writeUInt16BE(length, 1); return bytes;
  }
  if (length <= 0xffffffff) {
    const bytes = Buffer.alloc(5); bytes[0] = (major << 5) | 26; bytes.writeUInt32BE(length, 1); return bytes;
  }
  const bytes = Buffer.alloc(9); bytes[0] = (major << 5) | 27; bytes.writeBigUInt64BE(BigInt(length), 1); return bytes;
}
function cborInteger(value) {
  if (!Number.isSafeInteger(value)) {
    const bytes = Buffer.alloc(9); bytes[0] = 0xfb; bytes.writeDoubleBE(value, 1); return bytes;
  }
  return value >= 0 ? cborLength(0, value) : cborLength(1, -1 - value);
}
function cborText(value) { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([cborLength(3, bytes.length), bytes]); }
function cborJson(value) {
  if (value === null) return Buffer.from([0xf6]);
  if (typeof value === 'boolean') return Buffer.from([value ? 0xf5 : 0xf4]);
  if (typeof value === 'number') return cborInteger(value);
  if (typeof value === 'string') return cborText(value);
  if (Array.isArray(value)) return Buffer.concat([cborLength(4, value.length), ...value.map(cborJson)]);
  return Buffer.concat([cborLength(5, Object.keys(value).filter(key => value[key] !== undefined).length),
    ...Object.keys(value).sort().filter(key => value[key] !== undefined)
      .flatMap(key => [cborText(key), cborJson(value[key])])]);
}
function cborFact(fact) {
  return Buffer.concat([cborLength(5, 5),
    cborText('fact_id'), cborText(fact.fact_id),
    cborText('subject'), cborText(fact.subject),
    cborText('relation'), cborText(fact.relation),
    cborText('object'), cborText(fact.object),
    cborText('attributes'), cborJson(fact.attributes ?? {})]);
}
function cborPayload(payload) {
  return Buffer.concat([cborLength(5, 6),
    cborText('event_id'), cborText(payload.event_id),
    cborText('namespace'), cborText(payload.namespace),
    cborText('occurred_at'), cborText(payload.occurred_at),
    cborText('idempotency_key'), cborText(payload.idempotency_key),
    cborText('supersedes'), Buffer.concat([cborLength(4, (payload.supersedes ?? []).length), ...(payload.supersedes ?? []).map(cborText)]),
    cborText('facts'), Buffer.concat([cborLength(4, (payload.facts ?? []).length), ...(payload.facts ?? []).map(cborFact)])]);
}

const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]), format: 'der', type: 'pkcs8' });
const publicKey = createPublicKey(privateKey);
const publicHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const store = { events: [], effects: [], event_hashes: {}, idempotency: {} };
const canonicalHex = [];
for (const [index, timestamp] of ['2026-08-18T12:00:00.000Z', '2026-08-18T12:00:00Z', '2026-08-18T12:00:00.123Z'].entries()) {
  const payload = { event_id: `fixture-event-${index}`, namespace: 'fixture.commerce', occurred_at: timestamp,
    idempotency_key: `fixture-idempotency-${index}`, supersedes: [],
    facts: [{ fact_id: `fixture-fact-${index}`, subject: 'fixture-account', relation: 'fixture.relation', object: 'fixture-offer',
      attributes: { amount: 24900, enabled: true, nothing: null, label: 'synthetic fixture', values: ['x', 2], nested: { z: 'last', a: 'first' } } }],
  };
  const bytes = cborPayload(payload);
  const signature = sign(null, bytes, privateKey);
  if (!verify(null, bytes, publicKey, signature)) throw new Error('Synthetic fixture verification failed.');
  store.events.push({ payload, proof: { signer_id: 'fixture-operator', signature_hex: signature.toString('hex') } });
  const hash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  store.event_hashes[payload.event_id] = hash;
  store.idempotency[payload.idempotency_key] = hash;
  canonicalHex.push(bytes.toString('hex'));
}
const values = [
  { '\ue000': 1, '\u{1f4a9}': 2, a: 3 },
  [9007199254740991, 9007199254740992, -9007199254740991, -9007199254740992, 1.5, -1.5, 0],
  { null: null, false: false, true: true, nested: [{ b: 'b', a: 'a' }] },
];
const fixture = { provenance: 'Synthetic fixtures made by the unchanged retained-client CBOR algorithm and Node Ed25519; no customer or production key data.',
  audit_input: { public_keys: { 'fixture-operator': publicHex }, store }, canonical_hex: canonicalHex,
  attribute_encoding_cases: values.map(value => ({ value, canonical_hex: cborJson(value).toString('hex') })),
};
mkdirSync(new URL('../rust/crates/check-license-online/tests/fixtures/', import.meta.url), { recursive: true });
writeFileSync(new URL('../rust/crates/check-license-online/tests/fixtures/retained-event-audit.json', import.meta.url), JSON.stringify(fixture, null, 2) + '\n');
process.stdout.write(JSON.stringify({ fixtures: store.events.length, attribute_encoding_cases: values.length, synthetic_only: true }) + '\n');
