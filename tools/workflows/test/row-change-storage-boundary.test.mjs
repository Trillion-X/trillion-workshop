import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { ENGINE_REPOSITORIES } from '../../build-engine-modules-for-web-hosts/build/build-crate-for-a-web-host.mjs';

const ROUTER = 'workflow:route-each-row-change';
const DATABASE_CRATE = new RegExp(`(?:^|[-_])(?:${[
  'postgres(?:ql)?', 'libpq', 'pq-sys', 'sqlx', 'rusqlite', 'sqlite[23]?', 'libsqlite3', 'libsql',
  'deadpool', 'diesel', 'sea-orm', 'mysql', 'mariadb', 'odbc', 'tiberius', 'oracle', 'duckdb',
  'mongodb', 'redis', 'dynamodb', 'scylla', 'cassandra', 'clickhouse', 'rocksdb', 'lmdb', 'sled', 'redb', 'surrealdb', 'neo4j',
].join('|')})(?:$|[-_])`, 'i');

// The engine already used SQLite for its own wake journal in release fe905d0f8.
// A second declaration, alias, target, or expanded feature set is outside this baseline.
const WAKE_JOURNAL = {
  name: 'rusqlite',
  source: 'registry+https://github.com/rust-lang/crates.io-index',
  req: '=0.32.1',
  kind: null,
  rename: null,
  optional: false,
  uses_default_features: true,
  features: ['bundled', 'hooks', 'limits'],
  target: null,
  registry: null,
};

function newDatabaseDependencies(dependencies, baseline = null) {
  let existingJournal = false;
  return dependencies.filter(dependency => {
    if (!DATABASE_CRATE.test(dependency.name)) return false;
    const declared = { ...dependency, features: [...dependency.features].sort() };
    if (!existingJournal && isDeepStrictEqual(declared, baseline)) {
      existingJournal = true;
      return false;
    }
    return true;
  });
}

const SQL_TOOL = /\btool:run-sql-in-my-database\b/i;
const STORAGE_FIELD = /^(?:sql|sql_query|query_sql|table(?:_name)?|schema_name|relation_name)$/i;
const STORAGE_NAME = /\b(?:workflow_recipes|row_changes|kept_waiter_places|record_row_change|pg_catalog|information_schema|postgres(?:ql)?|sqlite|mysql)\b|\bpublic"?\s*\.\s*"?[a-z_]/i;
const LEADING_COMMENTS = /^\s*(?:(?:--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)\s*)*/;
const SQL_STATEMENTS = [
  /^select\s|^values\s*\(/i,
  /^with\s+(?:recursive\s+)?\S+\s*(?:\([^)]*\)\s*)?as\s*\(/i,
  /^(?:insert|replace)\s+into\b|^update\s+\S+\s+set\b|^delete\s+from\b/i,
  /^(?:create|alter|drop|truncate)\s+(?:(?:temp(?:orary)?|or\s+replace|unique|materialized)\s+)*(?:table|view|index|schema|sequence|function|trigger)\b/i,
  /^explain\s+(?:\([^)]*\)\s*|analyze\s+)?(?:select|with|update|delete|insert)\b/i,
  /^(?:copy|merge\s+into)\s+\S+\s+(?:from|to|using)\b/i,
  /^do\s+(?:language\s+\S+\s+)?(?:\$[\w]*\$|')|^call\s+[\w.]+\s*\(/i,
  /^(?:comment\s+on|lock\s+table|refresh\s+materialized\s+view|start\s+transaction)\b/i,
  /^(?:grant|revoke)\b[\s\S]+\b(?:on|to|from)\b|^set\s+[\w.]+\s*(?:=|\bto\b)/i,
];

function routerStorageReferences(value, path = '$') {
  if (typeof value === 'string') {
    const problems = [];
    if (SQL_TOOL.test(value)) problems.push(`${path}: names the SQL tool`);
    if (STORAGE_NAME.test(value)) problems.push(`${path}: names physical storage`);
    const uncommented = value.replace(LEADING_COMMENTS, '');
    if (SQL_STATEMENTS.some(statement => statement.test(uncommented))) problems.push(`${path}: contains SQL`);
    return problems;
  }
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const at = Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`;
    const problems = [];
    if (STORAGE_FIELD.test(key)) problems.push(`${at}: declares a storage field`);
    if (STORAGE_NAME.test(key) || SQL_TOOL.test(key)) problems.push(`${at}: names physical storage`);
    return problems.concat(routerStorageReferences(child, at));
  });
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const configuredManifest = process.env.ENGINE_STORAGE_BOUNDARY_MANIFEST;
const manifest = configuredManifest ?? join(ENGINE_REPOSITORIES.find(({ name }) => name === 'trillion-rust').root, 'Cargo.toml');
const liveRow = process.env.ROW_CHANGE_ROUTER_LIVE_ROW;

test('the engine manifest adds no database dependency', {
  skip: !configuredManifest && !existsSync(manifest) && 'Set ENGINE_STORAGE_BOUNDARY_MANIFEST to the engine Cargo.toml',
}, () => {
  const path = realpathSync(manifest);
  const metadata = JSON.parse(execFileSync('cargo', [
    'metadata', '--manifest-path', path, '--format-version', '1', '--no-deps', '--offline', '--locked',
  ], { encoding: 'utf8' }));
  const members = new Set(metadata.workspace_members);
  const enginePackages = metadata.packages.filter(pkg => members.has(pkg.id));
  assert.ok(enginePackages.length, `Cargo metadata did not contain any workspace packages for ${path}`);

  // The current runtime still compiles the relocated wake module. Follow that
  // declaration when locating the existing journal and its native-host test.
  const movedWake = join(metadata.workspace_root, 'tools/wake/src/mod.rs');
  const ownerPackages = enginePackages.filter(pkg => {
    if (existsSync(join(dirname(pkg.manifest_path), 'src/wake/store.rs'))) return true;
    const library = pkg.targets.find(target => target.kind.includes('lib'));
    if (!library || !existsSync(join(dirname(movedWake), 'store.rs'))) return false;
    const module = readFileSync(library.src_path, 'utf8')
      .match(/#\[path\s*=\s*"([^"]+)"\]\s*pub mod wake;/);
    return module && resolve(dirname(library.src_path), module[1]) === movedWake;
  });
  const configuredJournal = process.env.ENGINE_STORAGE_BOUNDARY_JOURNAL_MANIFEST;
  assert.ok(configuredJournal || ownerPackages.length <= 1, 'More than one package declares the wake journal source');
  const journal = configuredJournal ? realpathSync(configuredJournal) : ownerPackages[0]?.manifest_path;

  const testPackages = journal ? enginePackages.filter(pkg =>
    pkg.manifest_path !== journal
    && pkg.targets.some(target => target.kind.includes('test') && basename(target.src_path) === 'native_host_cli.rs')
    && pkg.dependencies.some(dependency => dependency.kind === null && dependency.path === dirname(journal)),
  ) : [];
  const configuredTests = process.env.ENGINE_STORAGE_BOUNDARY_JOURNAL_TESTS_MANIFEST;
  assert.ok(configuredTests || testPackages.length <= 1, 'More than one package declares the native host journal check');
  const journalTests = configuredTests ? realpathSync(configuredTests) : testPackages[0]?.manifest_path;

  const permitted = new Map();
  if (journal) permitted.set(journal, WAKE_JOURNAL);
  if (journalTests) {
    assert.ok(!permitted.has(journalTests), 'The journal and its test use must be declared in different manifests');
    permitted.set(journalTests, { ...WAKE_JOURNAL, kind: 'dev' });
  }
  for (const permittedPath of permitted.keys()) {
    assert.ok(enginePackages.some(pkg => pkg.manifest_path === permittedPath), `Journal manifest is not a workspace member: ${permittedPath}`);
  }
  const declarations = enginePackages.flatMap(pkg =>
    newDatabaseDependencies(pkg.dependencies, permitted.get(pkg.manifest_path)).map(dependency => ({
      package: pkg.name,
      dependency: dependency.name,
      kind: dependency.kind,
      target: dependency.target,
      alias: dependency.rename,
    })),
  );
  assert.deepEqual(declarations, []);
});

test('the router recipe has no SQL or physical storage names', () => {
  const recipe = readJson(new URL('../recipes/route-each-row-change.json', import.meta.url));
  assert.ok(recipe.records?.some(record => record.payload?.id === ROUTER), `Missing ${ROUTER} recipe`);
  assert.deepEqual(routerStorageReferences(recipe), []);
});

test('the router kit has no SQL or physical storage names', () => {
  const kit = readJson(new URL('../kits/route-each-row-change.json', import.meta.url));
  assert.ok(kit.workflows?.includes(ROUTER), `Missing ${ROUTER} kit reference`);
  assert.deepEqual(routerStorageReferences(kit), []);
});

// Set ROW_CHANGE_ROUTER_LIVE_ROW to the JSON result of a fresh owner read for each pursuit at deployment.
// Accept a successful SQL tool response, the rows it returned, or the one row itself.
test('the authoritative router row has no SQL or physical storage names', {
  skip: !liveRow && 'Set ROW_CHANGE_ROUTER_LIVE_ROW to a fresh authoritative row readback',
}, () => {
  const capture = readJson(liveRow);
  if (capture.exit_code != null) assert.equal(capture.exit_code, 0, 'The owner read failed');
  const rows = capture.result?.rows ?? (Array.isArray(capture) ? capture : [capture]);
  const matches = rows.filter(row => row?.recipe === ROUTER);
  assert.equal(matches.length, 1, `Expected one authoritative ${ROUTER} row`);
  assert.ok(matches[0].definition?.steps?.length, 'The authoritative row must include its definition');
  assert.deepEqual(routerStorageReferences(matches[0]), []);
});

test('the guards detect renamed and target-specific clients, SQL, and table references', () => {
  const alias = { ...WAKE_JOURNAL, name: 'tokio-postgres', rename: 'transport', target: 'cfg(unix)' };
  const alternative = { ...WAKE_JOURNAL, name: 'mysql', rename: 'driver' };
  const renamedJournal = { ...WAKE_JOURNAL, rename: 'other_journal' };
  assert.deepEqual(newDatabaseDependencies([WAKE_JOURNAL, alias, alternative, renamedJournal], WAKE_JOURNAL), [alias, alternative, renamedJournal]);
  assert.deepEqual(newDatabaseDependencies([WAKE_JOURNAL], { ...WAKE_JOURNAL, kind: 'dev' }), [WAKE_JOURNAL]);

  const bad = { uses: [{ step: { tool: 'tool:run-sql-in-my-database', table: 'inventory',
    statement: '/* comment */\nWITH x AS (SELECT 1) SELECT * FROM x', fallback: 'public.inventory',
    documentation: 'Read workflow_recipes before dispatch.' } }] };
  assert.deepEqual(routerStorageReferences(bad), [
    '$.uses[0].step.tool: names the SQL tool',
    '$.uses[0].step.table: declares a storage field',
    '$.uses[0].step.statement: contains SQL',
    '$.uses[0].step.fallback: names physical storage',
    '$.uses[0].step.documentation: names physical storage',
  ]);
  for (const sql of ['-- keep this quiet\nSELECT 1', 'DROP TABLE inventory', "SET lock_timeout = '2s'"]) {
    assert.deepEqual(routerStorageReferences(sql), ['$: contains SQL']);
  }
  assert.deepEqual(routerStorageReferences({ part: { where: 'sample-source', place: 'lesson_request' }, name: 'input.workflow_reader' }), []);
});
