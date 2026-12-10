// A folder that keeps what was read by an identity once (local-identity-cache.mjs): a value read again comes from the folder, a
// value past the byte budget goes least recently read first, a cache with no folder keeps nothing, and this computer's settings name the folder and its budget.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { identityCacheHere, openIdentityCache } from '../do-work/local-identity-cache.mjs';

const folder = () => mkdtempSync(join(tmpdir(), 'identity-cache-'));
const identity = letter => `1f:${letter.repeat(64)}`;

test('a value put is got back whole, by its identity, and counted as a hit; one never put is a miss', () => {
  const cache = openIdentityCache({ dir: join(folder(), 'held'), budgetBytes: 1024 });
  assert.equal(cache.get(identity('a')), null);
  cache.put(identity('a'), Buffer.from('line one'));
  assert.equal(cache.get(identity('a')).toString('utf8'), 'line one');
  assert.deepEqual({ ...cache.stats(), dir: null }, { hits: 1, misses: 1, kept: 1, dir: null });
});

test('past the budget the least recently read values go first, down to nine tenths of the budget', () => {
  const dir = folder(), cache = openIdentityCache({ dir, budgetBytes: 100 });
  const age = (letter, secondsAgo) => { const at = new Date(Date.now() - secondsAgo * 1000); utimesSync(join(dir, `1f_${letter.repeat(64)}`), at, at); };
  for (const letter of 'abc') cache.put(identity(letter), Buffer.alloc(30, letter));
  age('a', 30); age('b', 20); age('c', 10);
  // reading a makes it the newest, so b is now the one not read longest
  assert.ok(cache.get(identity('a')));
  // 4 x 30 is 120, over 100: the least recently read goes until 90 or less is held, so b alone goes
  cache.put(identity('d'), Buffer.alloc(30, 'd'));
  assert.deepEqual(readdirSync(dir).map(name => name.slice(3, 4)).sort(), ['a', 'c', 'd']);
  assert.equal(cache.get(identity('b')), null);
});

test('a value already held is not written again, and no half-written file is ever a value', () => {
  const dir = folder(), cache = openIdentityCache({ dir, budgetBytes: 1024 });
  cache.put(identity('a'), Buffer.from('one'));
  cache.put(identity('a'), Buffer.from('other'));
  assert.equal(cache.get(identity('a')).toString('utf8'), 'one');
  assert.equal(readdirSync(dir).filter(name => name.endsWith('.part')).length, 0);
  assert.equal(cache.stats().kept, 1);
});

test('a cache with no folder keeps nothing and answers null', () => {
  const none = openIdentityCache(null);
  none.put(identity('a'), Buffer.from('x'));
  assert.equal(none.get(identity('a')), null);
  assert.equal(none.stats().dir, null);
});

test('this computer\'s run-sql settings name the folder and budget; none is no cache; a malformed one is refused by name', () => {
  const home = settings => {
    const at = mkdtempSync(join(tmpdir(), 'identity-cache-home-'));
    if (settings !== undefined) {
      mkdirSync(join(at, '.config', 'run-sql-in-my-database'), { recursive: true });
      writeFileSync(join(at, '.config', 'run-sql-in-my-database', 'settings.json'), JSON.stringify(settings));
    }
    return at;
  };
  assert.equal(identityCacheHere(home(undefined)), null);
  assert.equal(identityCacheHere(home({ local_reader: ['x'] })), null);
  assert.deepEqual(identityCacheHere(home({ identity_cache: { dir: '/work/cache', budget_mb: 200 } })), { dir: '/work/cache', budgetBytes: 200 * 1024 * 1024 });
  for (const bad of [{ dir: 'relative', budget_mb: 5 }, { dir: '/work/cache', budget_mb: 0 }, { dir: '/work/cache' }, null, 'x']) {
    assert.throws(() => identityCacheHere(home({ identity_cache: bad })), /malformed identity_cache/);
  }
  assert.equal(existsSync('/work/cache'), false);
});
