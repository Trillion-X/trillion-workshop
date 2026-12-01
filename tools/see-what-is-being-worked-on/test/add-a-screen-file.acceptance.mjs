import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const tool = 'tool:serve-the-task-pages';
const root = process.env.ADOPTED_TOOL_SOURCE ?? checkout;
const packageName = 'see-what-is-being-worked-on';

async function declaredFolder() {
  const owner = await realpath(join(root, 'tools', packageName));
  const card = join(owner, 'what-this-tool-does-and-how-to-run-it.json');
  const original = await readFile(card);
  const { records } = JSON.parse(original);
  const declaration = records.find(({ payload }) => payload?.id === tool)?.payload.invoke.pages;
  assert.ok(declaration, `${tool} has no invoke.pages folder`);
  assert.equal(declaration.package, packageName);
  const folder = await realpath(join(owner, declaration.folder));
  assert.ok(folder.startsWith(owner + sep), 'The page folder must be inside its tool');
  return { folder, card, original };
}

test('C5: a new file under the declared tool folder appears immediately and disappears on removal', { skip: process.platform !== 'darwin' }, async () => {
  const { folder, card, original } = await declaredFolder();
  const marker = randomUUID();
  const name = `screen-file-check-${marker}.html`;
  const path = join(folder, name);
  const address = `http://127.0.0.1:8788/pages/${tool}/${name}`;
  const ask = () => fetch(address, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  const absent = async () => {
    const reply = await ask();
    await reply.body?.cancel();
    assert.equal(reply.status, 404);
  };
  await absent();
  const contents = `<!doctype html><title>${marker}</title><p>${marker}</p>\n`;
  await writeFile(path, contents, { flag: 'wx' });
  try {
    const reply = await ask();
    assert.equal(reply.status, 200, 'The running engine must read this adopted folder directly');
    assert.equal(await reply.text(), contents);
  } finally {
    execFileSync('/usr/bin/trash', [path]);
  }
  await absent();
  assert.deepEqual(await readFile(card), original);
});
