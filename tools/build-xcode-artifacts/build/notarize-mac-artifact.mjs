import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { appStoreConnect, heldKey } from '../../app-release-access/read-data/app-store-connect.mjs';
import { signRequest } from '../../read-objects-in-an-s3-store/do-work/read-objects.mjs';

const SUBMISSIONS = '/notary/v2/submissions';
const POLL_MS = 15_000;
const WAIT_MS = 30 * 60_000;
const REGION = 'us-west-2';
const encodePart = part => encodeURIComponent(part).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());

function uploadTarget({ bucket, object, awsAccessKeyId, awsSecretAccessKey, awsSessionToken } = {}) {
  if (typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)
      || typeof object !== 'string' || !object
      || ![awsAccessKeyId, awsSecretAccessKey, awsSessionToken].every(value => typeof value === 'string' && value)
      || object.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Apple did not supply a valid notarization upload destination.');
  }
  const url = `https://${bucket}.s3-accelerate.amazonaws.com/${object.split('/').map(encodePart).join('/')}`;
  return { url, keyId: awsAccessKeyId, secret: awsSecretAccessKey, sessionToken: awsSessionToken };
}

export async function notarizeMacArtifact(file, { notary, upload = fetch, pause = wait, now = Date.now }) {
  const artifact = statSync(file);
  if (!artifact.isFile() || artifact.size < 1 || artifact.size > 5 * 1024 ** 3) {
    throw new Error('Notarization needs a release file from 1 byte to 5 GiB.');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const sha256 = hash.digest('hex');

  const { data } = await notary.post(SUBMISSIONS, { submissionName: basename(file), sha256 }, [200, 201]);
  if (typeof data?.id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(data.id)) {
    throw new Error('Apple did not return a notarization submission ID.');
  }
  const target = uploadTarget(data.attributes);
  const headers = signRequest({ method: 'PUT', ...target, region: REGION, payloadHash: sha256 });
  const response = await upload(target.url, {
    method: 'PUT',
    headers: { ...headers, 'content-length': String(artifact.size) },
    body: Readable.toWeb(createReadStream(file)),
    duplex: 'half',
    redirect: 'error',
    signal: AbortSignal.timeout(Math.max(60_000, Math.ceil(artifact.size / 256))),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`The Apple notarization upload returned HTTP ${response.status}.`);

  const path = `${SUBMISSIONS}/${data.id}`;
  const deadline = now() + WAIT_MS;
  while (now() < deadline) {
    const { data: status } = await notary.get(path);
    switch (status?.attributes?.status) {
      case 'Accepted': return data.id;
      case 'In Progress': await pause(POLL_MS); break;
      case 'Invalid':
      case 'Rejected': throw new Error(`Apple did not accept notarization submission ${data.id}.`);
      default: throw new Error(`Apple returned an unknown status for notarization submission ${data.id}.`);
    }
  }
  throw new Error(`Apple has not finished notarization submission ${data.id} within 30 minutes.`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const file = process.argv[2];
    if (!file) throw new Error('Name the Mac release artifact to notarize.');
    const apiKey = heldKey(readFileSync(0, 'utf8'));
    const id = await notarizeMacArtifact(file, { notary: appStoreConnect({ apiKey }).notary });
    console.log(`Apple accepted notarization submission ${id}.`);
  } catch (error) {
    // Suppress request and credential details supplied by lower-level libraries.
    console.error(error instanceof TypeError || error instanceof SyntaxError || error.cause ? 'The notarization service could not be reached.' : error.message);
    process.exitCode = 1;
  }
}
