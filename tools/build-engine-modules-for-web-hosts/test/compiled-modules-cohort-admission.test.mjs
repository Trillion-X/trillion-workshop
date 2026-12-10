// Opposing-process checks use the actual builder and ordinary module consumers,
// with synthetic compiler executables so no Rust or WASM toolchain is run.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { BUILD_SCRIPT_FILES } from '../build/compiled-modules.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The sandbox is a made-up Workshop: this tool's build scripts and the cache-folder rule they read, a made-up tool with
// made-up crates, and the built modules.
const source = fileURLToPath(new URL('..', import.meta.url));
const cacheRule = fileURLToPath(new URL('../../process-session/do-work/computer-cache-folder.mjs', import.meta.url));
const TOOL = 'tools/build-engine-modules-for-web-hosts';
const CRATES = 'tools/made-up-crates/crates';
const BUILD = `${TOOL}/build`;
const crateNames = ['http-client', 'workflow-engine', 'screen-arrangement', 'composition-engine'];
// One build runs the compiler once for each crate row and once more, so a count follows the rows (never a fixed number).
const perBuild = crateNames.length + 1;
const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixture() {
  const sandbox = realpathSync(tempFolder(join(tmpdir(), 'compiled-modules-cohort-')));
  const home = join(sandbox, 'app');
  mkdirSync(home);
  const built = join(home, TOOL, 'built-stored-bytes');
  mkdirSync(join(home, BUILD), { recursive: true });
  for (const name of BUILD_SCRIPT_FILES) {
    cpSync(join(source, 'build', name), join(home, BUILD, name));
  }
  // The made-up Workshop has the one made-up engine beside it, named trillion-rust, holding every shared file.
  const realData = JSON.parse(readFileSync(join(source, 'build', 'engine-tool-data.json'), 'utf8'));
  writeFileSync(join(home, BUILD, 'engine-repositories.json'), '{"repositories":["trillion-rust"]}\n');
  writeFileSync(join(home, BUILD, 'engine-tool-data.json'), JSON.stringify({ 'trillion-rust': Object.assign({}, ...Object.values(realData)) }));
  mkdirSync(join(home, 'tools/process-session/do-work'), { recursive: true });
  cpSync(cacheRule, join(home, 'tools/process-session/do-work/computer-cache-folder.mjs'));
  writeFileSync(join(home, 'package.json'), '{"type":"module"}\n');
  const nodeModules = dirname(dirname(dirname(fileURLToPath(import.meta.resolve('@noble/hashes/blake3.js')))));
  symlinkSync(nodeModules, join(home, 'node_modules'), 'dir');
  for (const name of crateNames) {
    mkdirSync(join(home, CRATES, name, 'src'), { recursive: true });
    writeFileSync(join(home, CRATES, name, 'Cargo.toml'), `[package]\nname = "${name}"\nversion = "0.1.0"\n`);
    writeFileSync(join(home, CRATES, name, 'src/lib.rs'), `// source ${name}\n`);
  }
  writeFileSync(join(home, CRATES, 'Cargo.toml'), '[workspace]\nmembers = ["*"]\n');
  writeFileSync(join(home, CRATES, 'Cargo.lock'), '[[package]]\nname = "wasm-bindgen"\nversion = "0.2.120"\n');
  for (const [part, file] of [
    ['tools/browse-and-upload-my-files/built-stored-bytes/content-chunks', 'chunks.bin'],
    ['tools/formula-engine/built-stored-bytes/formula-engine', 'evaluate.bin'],
  ]) {
    mkdirSync(join(home, part), { recursive: true });
    writeFileSync(join(home, part, file), 'owner bytes');
  }

  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'cargo'), `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const names=${JSON.stringify(crateNames)}, args=process.argv.slice(2);
if(args[0]==='locate-project') console.log(join(dirname(dirname(args[args.indexOf('--manifest-path')+1])),'Cargo.toml'));
else if(args[0]==='metadata') { if(process.env.FAKE_METADATA_FAIL)process.exit(92);
 const file=join(process.cwd(),'../../../fixture-metadata.json'),metadata=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{};
 const workspaces=process.env.FAKE_WORKSPACES?JSON.parse(process.env.FAKE_WORKSPACES):{[process.cwd()]:names};
 const packages=Object.entries(workspaces).flatMap(([workspace,members])=>members.map(name=>({id:name,name,source:null,metadata:metadata[name]??{},manifest_path:join(workspace,name,'Cargo.toml')})));
 const selected=args.includes('--no-deps')?packages.filter(item=>dirname(item.manifest_path)===join(process.cwd(),item.name)):packages;
 console.log(JSON.stringify({packages:selected,resolve:{nodes:packages.map(({id})=>({id,deps:[]}))}})); }
else { const crate=args[args.indexOf('-p')+1], target=args[args.indexOf('--target')+1];
 appendFileSync(process.env.FAKE_LOG,JSON.stringify({crate,target,generation:process.env.FAKE_GENERATION})+'\\n');
 if(process.env.FAKE_FAIL===crate) process.exit(17);
 if(process.env.FAKE_MUTATE_INPUT&&crate==='http-client')appendFileSync(process.env.FAKE_MUTATE_INPUT,'\\n');
 const folder=join(process.env.CARGO_TARGET_DIR,target,'release');mkdirSync(folder,{recursive:true});writeFileSync(join(folder,crate.replaceAll('-','_')+'.wasm'),Buffer.from(${JSON.stringify([...wasm])})); }
` , { mode: 0o755 });
  writeFileSync(join(bin, 'wasm-bindgen'), `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';import { join } from 'node:path';
const args=process.argv.slice(2);if(args[0]==='--version') console.log('wasm-bindgen 0.2.120');else { const folder=args[args.indexOf('--out-dir')+1],name=args[args.indexOf('--out-name')+1];mkdirSync(folder,{recursive:true});
writeFileSync(join(folder,name+'.js'),'export function initSync() { return '+JSON.stringify(process.env.FAKE_GENERATION)+'; }\\n');writeFileSync(join(folder,name+'_bg.wasm'),Buffer.from(${JSON.stringify([...wasm])})); }
`, { mode: 0o755 });


  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TRILLION_CARGO_TARGET_DIR: join(home, 'cache/cargo-target'),
    FAKE_LOG: join(home, 'compiler.log'),
  };
  const children = [];
  function run(args = [`${BUILD}/build-compiled-modules.mjs`], extra = {}) {
    const child = spawn(process.execPath, args, { cwd: home, env: { ...env, FAKE_GENERATION: 'A', ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', bytes => { output += bytes; });
    child.stderr.on('data', bytes => { output += bytes; });
    const ended = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal, output })));
    // A guard against a build that never ends, not a speed budget: one build starts about thirty stand-in programs
    // (cargo, wasm-bindgen, git), and on this Mac each start of a new script in a temp folder took 1 to 3 s while the system
    // checked it (106 s for one build at a load of 15, Dec 10 2026), so 30 s stopped builds that were working.
    const timer = setTimeout(() => child.kill('SIGTERM'), 600000);
    ended.finally(() => clearTimeout(timer));
    children.push({ child, ended });
    return { child, ended };
  }
  const log = () => existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  async function done() {
    for (const { child, ended } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await ended;
    }
    rmSync(sandbox, { recursive: true, force: true });
  }
  const declarePackage = (crate, metadata) => {
    const metadataPath = join(home, 'fixture-metadata.json');
    const declarations = existsSync(metadataPath) ? JSON.parse(readFileSync(metadataPath, 'utf8')) : {};
    declarations[crate] = metadata;
    writeFileSync(metadataPath, JSON.stringify(declarations));
    // Retain the declaration in crate source, as real Cargo metadata does. Malformed cases exercise its JSON contract.
    const files = metadata?.['compiled-module']?.['source-files'];
    const sourceText = Array.isArray(files) && files.every(file => typeof file === 'string')
      ? `source-files = ${JSON.stringify(files)}`
      : null;
    writeFileSync(join(home, CRATES, crate, 'Cargo.toml'), `[package]\nname = "${crate}"\nversion = "0.1.0"\n` +
      (sourceText ? `\n[package.metadata.compiled-module]\n${sourceText}\n` : `\n# malformed fixture metadata: ${JSON.stringify(metadata)}\n`));
  };
  const declare = metadata => declarePackage('http-client', metadata);
  return { home, sandbox, built, env, run, log, done, declare, declarePackage };
}

async function waitFor(check, message) {
  const until = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > until) throw new Error(message);
    await delay(10);
  }
}

test('primary build qualification checks the dependency closure, not unrelated native peers', async () => {
  const f = fixture();
  const engine = join(f.sandbox, 'trillion-rust'), needed = join(engine, 'crates/needed');
  const git = (...args) => execFileSync('git', ['-C', engine, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    mkdirSync(join(needed, 'src'), { recursive: true });
    mkdirSync(join(engine, 'crates/native/src'), { recursive: true });
    mkdirSync(join(engine, '.cargo'));
    writeFileSync(join(needed, 'Cargo.toml'), '[package]\nname = "needed"\nversion = "0.1.0"\n');
    writeFileSync(join(needed, 'src/lib.rs'), '// dependency bytes\n');
    writeFileSync(join(needed, '.gitignore'), 'ignored-input.rs\n');
    writeFileSync(join(engine, 'crates/native/src/lib.rs'), '// unrelated native bytes\n');
    writeFileSync(join(engine, 'crates/Cargo.toml'), '[workspace]\nmembers = ["needed", "native"]\n');
    writeFileSync(join(engine, 'crates/Cargo.lock'), 'version = 4\n\n[[package]]\nname = "needed"\nversion = "0.1.0"\n');
    writeFileSync(join(engine, '.cargo/config.toml'), '[build]\njobs = 2\n');
    git('init', '-b', 'main');
    git('config', 'user.name', 'Module fixture'); git('config', 'user.email', 'module@example.invalid');
    git('add', '.'); git('commit', '-m', 'synthetic module source closure');
    const commit = git('rev-parse', 'HEAD');
    const fingerprint = async (strict = true) => {
      const code = `import{crateSourceFingerprint}from'./${BUILD}/compiled-modules.mjs';console.log(await crateSourceFingerprint(
        ['../../trillion-rust/crates/needed'],[],{'../../trillion-rust/crates':${JSON.stringify(commit)}},{verifyWorkingTree:${strict}}));`;
      return f.run(['--input-type=module', '-e', code]).ended;
    };
    const clean = await fingerprint(); assert.equal(clean.code, 0, clean.output);
    writeFileSync(join(engine, 'crates/native/src/lib.rs'), '// live native peer, outside this dependency closure\n');
    writeFileSync(join(engine, 'crates/.DS_Store'), 'unrelated metadata');
    const outside = await fingerprint(); assert.equal(outside.code, 0, outside.output); assert.equal(outside.output, clean.output);

    writeFileSync(join(needed, 'src/lib.rs'), '// unqualified dependency bytes\n');
    // A committed-source identity alone still matches: it is insufficient to qualify what Cargo actually reads.
    const projection = await fingerprint(false); assert.equal(projection.code, 0, projection.output); assert.equal(projection.output, clean.output);
    const changed = await fingerprint(); assert.notEqual(changed.code, 0); assert.match(changed.output, /input differs from recorded commit/);
    writeFileSync(join(needed, 'src/lib.rs'), '// dependency bytes\n');

    for (const name of ['untracked.rs', 'ignored-input.rs']) {
      const file = join(needed, name); writeFileSync(file, '// extra input\n');
      const added = await fingerprint(); assert.notEqual(added.code, 0); assert.match(added.output, /input file set differs/);
      rmSync(file);
    }
    for (const [file, bytes] of [
      [join(engine, 'crates/Cargo.toml'), '[workspace]\nmembers = ["needed", "native"]\n# changed workspace input\n'],
      [join(engine, 'crates/Cargo.lock'), 'version = 4\n# changed lock input\n'],
      [join(engine, '.cargo/config.toml'), '[build]\nrustflags = ["--cfg", "different"]\n'],
    ]) {
      const prior = readFileSync(file); writeFileSync(file, bytes);
      const refused = await fingerprint(); assert.notEqual(refused.code, 0); assert.match(refused.output, /differs from recorded commit/);
      writeFileSync(file, prior);
    }
    const config = join(engine, 'crates/rust-toolchain.toml'); writeFileSync(config, '[toolchain]\nchannel = "different"\n');
    const newConfiguration = await fingerprint(); assert.notEqual(newConfiguration.code, 0); assert.match(newConfiguration.output, /Uncommitted compiled-module configuration/);
    rmSync(config);
    const restored = await fingerprint(); assert.equal(restored.code, 0, restored.output); assert.equal(restored.output, clean.output);
    assert.equal(f.log().length, 0, 'source qualification never dispatches a compiler or creates module output');
    assert.equal(existsSync(f.built), false);
  } finally { await f.done(); }
});

test('revision-only engine projection refresh records every workspace and preserves the complete generation on failure', async () => {
  const f = fixture();
  const engine = join(f.sandbox, 'trillion-rust');
  const git = (...args) => execFileSync('git', ['-C', engine, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const put = (root, path, bytes) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), bytes); };
  const snapshot = () => {
    const files = {};
    const visit = folder => { for (const entry of readdirSync(join(f.built, folder), { withFileTypes: true })) {
      const file = join(folder, entry.name);
      if (entry.isDirectory()) visit(file); else files[file] = readFileSync(join(f.built, file)).toString('hex');
    } };
    visit(''); return files;
  };
  try {
    const members = {
      crates: ['http-client'],
      'tools/shared-code/crates': ['screen-arrangement', 'composition-engine'],
      'tools/workflows/crates': ['workflow-engine'],
    };
    f.env.FAKE_WORKSPACES = JSON.stringify(Object.fromEntries(Object.entries(members).map(([path, names]) => [join(engine, path), names])));
    for (const [path, names] of Object.entries(members)) {
      for (const name of names) {
        put(engine, `${path}/${name}/Cargo.toml`, `[package]\nname = "${name}"\nversion = "0.1.0"\n`);
        put(engine, `${path}/${name}/src/lib.rs`, `// unchanged ${name}\n`);
      }
      put(engine, `${path}/Cargo.toml`, `[workspace]\nmembers = ${JSON.stringify(names)}\n`);
      put(engine, `${path}/Cargo.lock`, '[[package]]\nname = "wasm-bindgen"\nversion = "0.2.120"\n');
    }
    put(engine, '.cargo/config.toml', '[build]\njobs = 2\n');
    const projection = 'tools/fixture-projection';
    put(engine, 'tools/published-tools.json', JSON.stringify({ projection: 'tools/project-fixture/project.mjs', tools: [{ folder: projection }] }));
    // A synthetic projection owner checks real source/destination bytes; the production verifier runs unchanged.
    put(engine, 'tools/project-fixture/project.mjs', `import assert from 'node:assert/strict';import{readFileSync}from'node:fs';import{join}from'node:path';
const [mode,destination,,source]=process.argv.slice(2);assert.equal(mode,'--check');assert.deepEqual(readFileSync(join(destination,'data.json')),readFileSync(join(source,'data.json')));console.log('1 Workshop files match the source projection.');\n`);
    const toolData = JSON.parse(readFileSync(join(f.home, BUILD, 'engine-tool-data.json'), 'utf8'));
    for (const [output, input] of Object.entries(toolData['trillion-rust'])) { put(engine, input, '{}\n'); put(f.home, output, '{}\n'); }
    put(engine, `${projection}/data.json`, '{"revision":"A"}\n');
    put(f.home, `${projection}/data.json`, '{"revision":"A"}\n');
    git('init', '-b', 'main');
    git('config', 'user.name', 'Module fixture'); git('config', 'user.email', 'module@example.invalid');
    git('add', '.'); git('commit', '-m', 'synthetic engine generation A');
    const a = git('rev-parse', 'HEAD');
    const expectedCommits = revision => Object.fromEntries(Object.keys(members).map(path => [`../../trillion-rust/${path}`, revision]));
    const initial = await f.run().ended;
    assert.equal(initial.code, 0, initial.output);
    assert.equal(f.log().length, perBuild);
    const receiptA = JSON.parse(readFileSync(join(f.built, 'fingerprint.json'), 'utf8'));
    assert.deepEqual(receiptA.workspace_commits, expectedCommits(a));
    const generationA = snapshot();
    const expectedOutputs = Object.fromEntries([
      ['held-values/http_client.js', 'export function initSync() { return "A"; }\n'],
      ['held-values/http_client_bg.wasm', wasm],
      ['workflow-engine/workflow_engine.js', 'export function initSync() { return "A"; }\n'],
      ['workflow-engine/workflow_engine_bg.wasm', wasm],
      ['screen-arrangement/screen_arrangement.js', 'export function initSync() { return "A"; }\n'],
      ['screen-arrangement/screen_arrangement_bg.wasm', wasm],
      ['composition-engine/composition_engine.js', 'export function initSync() { return "A"; }\n'],
      ['composition-engine/composition_engine.wasm', wasm],
      ['composition-engine/composition_engine_bg.wasm', wasm],
    ].map(([file, bytes]) => [file, Buffer.from(bytes).toString('hex')]));
    const outputBytes = generation => Object.fromEntries(Object.entries(generation).filter(([file]) => file !== 'fingerprint.json'));
    assert.deepEqual(outputBytes(generationA), expectedOutputs, 'all nine fake outputs have their complete expected bytes');

    // These two changed inputs belong to projection/data, outside every selected crate and compiler configuration.
    const data = 'tools/formula-engine/rules/evaluation-guards.json';
    for (const root of [engine, f.home]) {
      put(root, `${projection}/data.json`, '{"revision":"B"}\n');
      put(root, data, '{"revision":"B"}\n');
    }
    git('add', '.'); git('commit', '-m', 'synthetic projection and data revision B');
    const b = git('rev-parse', 'HEAD');
    assert.notEqual(b, a);
    assert.equal(git('diff', a, b, '--', ...Object.keys(members), '.cargo'), '', 'all selected crate, manifest, lock and configuration bytes remain identical');
    const failed = await f.run(undefined, { FAKE_FAIL: 'workflow-engine' }).ended;
    assert.notEqual(failed.code, 0, failed.output);
    assert.deepEqual(snapshot(), generationA, 'failed revision refresh keeps every original output and the entire A receipt');
    const afterFailure = f.log().length;
    assert.ok(afterFailure > perBuild, 'the stale A receipt cannot bypass the failed refresh compiler');
    const refreshed = await f.run().ended;
    assert.equal(refreshed.code, 0, refreshed.output);
    assert.equal(f.log().length, afterFailure + perBuild);
    const receiptB = JSON.parse(readFileSync(join(f.built, 'fingerprint.json'), 'utf8'));
    assert.equal(receiptB.fingerprint, receiptA.fingerprint, 'the revision-only change has no compiled source fingerprint change');
    assert.deepEqual(receiptB.workspace_commits, expectedCommits(b), 'all three external workspace references move to B together');
    assert.deepEqual(receiptB.files, receiptA.files);
    const generationB = snapshot();
    assert.deepEqual(outputBytes(generationB), expectedOutputs);
    const beforeRepeat = f.log().length;
    const repeated = await f.run().ended;
    assert.equal(repeated.code, 0, repeated.output);
    assert.match(repeated.output, /reused completed output/);
    assert.equal(f.log().length, beforeRepeat, 'same revision B is a real no-op with no additional fake compiler calls');
    assert.deepEqual(snapshot(), generationB);
  } finally { await f.done(); }
});

test('ordinary prepare holds one published generation while a producer waits to replace it', async () => {
  const f = fixture();
  try {
    const initial = f.run(undefined, { FAKE_GENERATION: 'A' });
    const initialResult = await initial.ended;
    assert.equal(initialResult.code, 0, initialResult.output);
    writeFileSync(f.env.FAKE_LOG, '');
    const gate = join(f.home, 'reader-at-first-folder');
    const release = join(f.home, 'release-reader');
    const preload = join(f.home, 'pause-reader.mjs');
    writeFileSync(preload, `import fs from 'node:fs';import{syncBuiltinESMExports}from'node:module';const cp=fs.cpSync;let stopped=false;fs.cpSync=(src,dst,options)=>{const answer=cp(src,dst,options);if(!stopped&&String(src).endsWith('/held-values')){stopped=true;fs.writeFileSync(${JSON.stringify(gate)},'ready');const until=Date.now()+15000;while(!fs.existsSync(${JSON.stringify(release)})){if(Date.now()>until)process.exit(93);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}}return answer};syncBuiltinESMExports();`);
    const reader = f.run(['--input-type=module', '-e', `import{prepareCompiledModules,COMPILED_MODULES,PAGE_COMPILED_MODULES}from'./${BUILD}/compiled-modules.mjs';await prepareCompiledModules({modules:[...COMPILED_MODULES,...PAGE_COMPILED_MODULES]});`], { NODE_OPTIONS: `--import=${preload}`, FAKE_GENERATION: 'reader' });
    await waitFor(() => existsSync(gate), 'the ordinary prepared-module consumer did not reach its first folder copy');

    writeFileSync(join(f.home, CRATES, 'workflow-engine/src/lib.rs'), '// source changed after reader admission\n');
    const producer = f.run(undefined, { FAKE_GENERATION: 'B' });
    await delay(300);
    assert.equal(f.log().length, 0, 'the producer must wait before invoking the compiler while the reader holds its generation');
    assert.equal(producer.child.exitCode, null, 'the producer remains admitted behind the reader');

    writeFileSync(release, 'go');
    const [readResult, buildResult] = await Promise.all([reader.ended, producer.ended]);
    assert.equal(readResult.code, 0, readResult.output);
    assert.equal(buildResult.code, 0, buildResult.output);
    for (const file of ['held-values/http_client.js', 'workflow-engine/workflow_engine.js', 'screen-arrangement/screen_arrangement.js']) {
      assert.match(readFileSync(join(f.home, 'dist', file), 'utf8'), /"A"/, `${file} must come from the same generation the reader admitted`);
    }
    assert.match(readFileSync(join(f.built, 'workflow-engine/workflow_engine.js'), 'utf8'), /"B"/, 'the waiting producer publishes the new generation after the reader finishes');
  } finally { await f.done(); }
});

test('ordinary builder recovers the old cohort after an interrupted publication move', async () => {
  const f = fixture();
  try {
    const initial = f.run(undefined, { FAKE_GENERATION: 'A' });
    const initialResult = await initial.ended;
    assert.equal(initialResult.code, 0, initialResult.output);
    const oldFingerprint = readFileSync(join(f.built, 'fingerprint.json'), 'utf8');
    const oldBytes = readFileSync(join(f.built, 'workflow-engine/workflow_engine.js'), 'utf8');
    writeFileSync(join(f.home, CRATES, 'workflow-engine/src/lib.rs'), '// changed before interrupted build\n');
    const preload = join(f.home, 'exit-between-renames.mjs');
    writeFileSync(preload, `import fs from 'node:fs';import{syncBuiltinESMExports}from'node:module';const rename=fs.renameSync;fs.renameSync=(from,to)=>{const result=rename(from,to);if(String(from).endsWith('/built-stored-bytes')&&String(to).endsWith('/previous'))process.exit(91);return result};syncBuiltinESMExports();`);
    const crashed = f.run(undefined, { NODE_OPTIONS: `--import=${preload}`, FAKE_GENERATION: 'B' });
    const crashResult = await crashed.ended;
    assert.equal(crashResult.code, 91, crashResult.output);
    assert.equal(existsSync(f.built), false, 'fixture reaches the real rename gap with the original cohort retained in recovery staging');
    assert.ok(readdirSync(join(f.home, TOOL)).some(name => name.startsWith('.compiled-modules-')));

    const retry = f.run(undefined, { FAKE_GENERATION: 'C', FAKE_FAIL: 'http-client' });
    const retryResult = await retry.ended;
    assert.notEqual(retryResult.code, 0, 'the synthetic compiler fails after the normal builder acquires ownership');
    assert.equal(readFileSync(join(f.built, 'fingerprint.json'), 'utf8'), oldFingerprint, 'recovery restores the entire original fingerprint before the failed retry');
    assert.equal(readFileSync(join(f.built, 'workflow-engine/workflow_engine.js'), 'utf8'), oldBytes, 'recovery preserves original module bytes');
    assert.equal(readdirSync(join(f.home, TOOL)).some(name => name.startsWith('.compiled-modules-')), false, 'completed recovery removes its private staging area');
  } finally { await f.done(); }
});

test('declared package DATA participates in ordinary compiled-module freshness without Cargo at admission', async () => {
  const f = fixture();
  try {
    f.declare({ 'compiled-module': { 'source-files': ['../../../../package.json'] } });
    const first = await f.run().ended; assert.equal(first.code, 0, first.output);
    const original = JSON.parse(readFileSync(join(f.built, 'fingerprint.json'), 'utf8'));
    assert.deepEqual(original.source_files, ['package.json']);
    const read = `import assert from 'node:assert/strict';import{committedModulesCurrent,withCommittedModules}from'./${BUILD}/compiled-modules.mjs';assert.equal(await committedModulesCurrent(),true);await withCommittedModules(metadata=>{assert.deepEqual(metadata.source_files,['package.json']);assert.ok(Object.isFrozen(metadata.source_files));});`;
    const admitted = await f.run(['--input-type=module', '-e', read], { WORKERS_CI: '1', FAKE_METADATA_FAIL: '1' }).ended;
    assert.equal(admitted.code, 0, admitted.output);
    writeFileSync(join(f.home, 'package.json'), '{"type":"module","packageData":"changed"}\n');
    const stale = await f.run(['--input-type=module', '-e', `import assert from 'node:assert/strict';import{committedModulesCurrent}from'./${BUILD}/compiled-modules.mjs';assert.equal(await committedModulesCurrent(),false);`], { FAKE_METADATA_FAIL: '1' }).ended;
    assert.equal(stale.code, 0, stale.output);
    const rebuilt = await f.run(undefined, { FAKE_GENERATION: 'B' }).ended; assert.equal(rebuilt.code, 0, rebuilt.output);
    assert.equal(f.log().length, 2 * perBuild, 'only changing declared package DATA causes the ordinary owner to compile again');
    assert.notEqual(JSON.parse(readFileSync(join(f.built, 'fingerprint.json'), 'utf8')).fingerprint, original.fingerprint);
    assert.match(readFileSync(join(f.built, 'workflow-engine/workflow_engine.js'), 'utf8'), /"B"/);
  } finally { await f.done(); }
});

test('two dependency-closure crates may declare the same app DATA without duplicate receipt entries', async () => {
  const f = fixture();
  try {
    const declaration = { 'compiled-module': { 'source-files': ['../../../../package.json'] } };
    f.declarePackage('workflow-engine', declaration);
    f.declarePackage('http-client', declaration);
    const first = await f.run().ended; assert.equal(first.code, 0, first.output);
    const receipt = JSON.parse(readFileSync(join(f.built, 'fingerprint.json'), 'utf8'));
    assert.deepEqual(receipt.source_files, ['package.json']);
    const admitted = await f.run(['--input-type=module', '-e', `import assert from 'node:assert/strict';import{committedModulesCurrent}from'./${BUILD}/compiled-modules.mjs';assert.equal(await committedModulesCurrent(),true);`], { FAKE_METADATA_FAIL: '1' }).ended;
    assert.equal(admitted.code, 0, admitted.output);
  } finally { await f.done(); }
});

test('empty source lists preserve the existing crate, workspace manifest, and lock fingerprint', async () => {
  const f = fixture();
  try {
    const first = await f.run().ended; assert.equal(first.code, 0, first.output);
    const original = JSON.parse(readFileSync(join(f.built, 'fingerprint.json'), 'utf8'));
    console.info('legacy fixture source fingerprint', original.fingerprint);
    const script = `import assert from 'node:assert/strict';import{crateSourceFingerprint}from'./${BUILD}/compiled-modules.mjs';const dirs=${JSON.stringify(original.crate_dirs)};assert.equal(await crateSourceFingerprint(dirs),${JSON.stringify(original.fingerprint)});assert.equal(await crateSourceFingerprint(dirs,[]),${JSON.stringify(original.fingerprint)});`;
    const checked = await f.run(['--input-type=module', '-e', script]).ended; assert.equal(checked.code, 0, checked.output);
  } finally { await f.done(); }
});

for (const [name, metadata, prepare] of [
  ['a nonobject compiled-module declaration', {'compiled-module': 'wrong'}],
  ['a misspelled declaration field', {'compiled-module': {'source_files': ['../../../../package.json']}}],
  ['a scalar source list', {'compiled-module': {'source-files': '../../../../package.json'}}],
  ['a nonstring source path', {'compiled-module': {'source-files': [42]}}],
  ['an absolute source path', {'compiled-module': {'source-files': ['/package.json']}}],
  ['an outside-app source path', {'compiled-module': {'source-files': ['../../../../../package.json']}}],
  ['a missing source file', {'compiled-module': {'source-files': ['../../../../missing.json']}}],
  ['a directory source', {'compiled-module': {'source-files': ['../../../../tools']}}],
  ['a lexical path alias', {'compiled-module': {'source-files': ['../../../../tools/../package.json']}}],
  ['a case alias', {'compiled-module': {'source-files': ['../../../../Package.json']}}],
  ['a symbolic file alias', {'compiled-module': {'source-files': ['../../../../alias.json']}}, f=>symlinkSync('package.json',join(f.home,'alias.json'))],
  ['a symbolic directory alias', {'compiled-module': {'source-files': ['../../../../alias/compiled-modules.mjs']}}, f=>symlinkSync(BUILD,join(f.home,'alias'),'dir')],
  ['a hard-link alias', {'compiled-module': {'source-files': ['../../../../alias.json']}}, f=>linkSync(join(f.home,'package.json'),join(f.home,'alias.json'))],
]) test(`ordinary builder refuses ${name} before invoking a compiler`, async () => {
  const f = fixture();
  try {
    prepare?.(f);f.declare(metadata);
    const result = await f.run().ended;
    assert.notEqual(result.code, 0, result.output);
    assert.equal(f.log().length, 0, 'an invalid declaration cannot get compiler or publication work');
    assert.equal(existsSync(f.built), false);
  } finally { await f.done(); }
});

test('ordinary builder restores omitted or undeclared app DATA receipt entries instead of reusing a waived stamp', async () => {
  const f = fixture();
  try {
    f.declare({'compiled-module': {'source-files': ['../../../../package.json']}});
    const first = await f.run().ended; assert.equal(first.code, 0, first.output);
    // The source identity: the record without `files`, the BLAKE3 of each built file, which follows the compiler's output.
    const sourceIdentity = () => { const { files, ...rest } = JSON.parse(readFileSync(join(f.built,'fingerprint.json'),'utf8')); return rest; };
    const old = sourceIdentity();
    const tamper = `import{readFileSync,writeFileSync}from'node:fs';import{BUILT_CRATES_FOLDER}from'./${BUILD}/compiled-modules.mjs';const path=BUILT_CRATES_FOLDER+'/fingerprint.json',value=JSON.parse(readFileSync(path));value.source_files=[];writeFileSync(path,JSON.stringify(value));`;
    const changed = await f.run(['--input-type=module','-e',tamper]).ended;assert.equal(changed.code,0,changed.output);
    const rebuild = await f.run(undefined,{FAKE_GENERATION:'B'}).ended;assert.equal(rebuild.code,0,rebuild.output);
    assert.equal(f.log().length, 2 * perBuild,'declared app DATA cannot be waived by a retained empty input list');
    assert.deepEqual(JSON.parse(readFileSync(join(f.built,'fingerprint.json'),'utf8')).source_files,['package.json']);
    assert.deepEqual(sourceIdentity(),old,'restoring the same declared inputs restores the same source identity');
    assert.match(readFileSync(join(f.built,'workflow-engine/workflow_engine.js'),'utf8'),/"B"/);
    writeFileSync(join(f.home,'extra.json'),'{}\n');
    const extra = tamper.replace('value.source_files=[]','value.source_files=["package.json","extra.json"]');
    const extraStamp = await f.run(['--input-type=module','-e',extra]).ended;assert.equal(extraStamp.code,0,extraStamp.output);
    const declared = await f.run(undefined,{FAKE_GENERATION:'C'}).ended;assert.equal(declared.code,0,declared.output);
    assert.equal(f.log().length, 3 * perBuild,'a retained but undeclared input cannot replace the declared app DATA list');
    assert.deepEqual(JSON.parse(readFileSync(join(f.built,'fingerprint.json'),'utf8')).source_files,['package.json']);
    assert.match(readFileSync(join(f.built,'workflow-engine/workflow_engine.js'),'utf8'),/"C"/);
  } finally { await f.done(); }
});

test('a declared package source changed during compilation refuses without publishing any new cohort', async () => {
  const f = fixture();
  try {
    f.declare({'compiled-module': {'source-files': ['../../../../package.json']}});
    const first = await f.run().ended;assert.equal(first.code,0,first.output);
    const oldFingerprint=readFileSync(join(f.built,'fingerprint.json'),'utf8'),oldBytes=readFileSync(join(f.built,'workflow-engine/workflow_engine.js'),'utf8');
    // Force the ordinary builder to start; its synthetic first compiler then changes only the declared DATA bytes again.
    writeFileSync(join(f.home,'package.json'),'{"type":"module","data":"before-build"}\n');
    const changed=await f.run(undefined,{FAKE_GENERATION:'B',FAKE_MUTATE_INPUT:join(f.home,'package.json')}).ended;
    assert.notEqual(changed.code,0);assert.match(changed.output,/sources changed during compilation/i);
    assert.equal(readFileSync(join(f.built,'fingerprint.json'),'utf8'),oldFingerprint);
    assert.equal(readFileSync(join(f.built,'workflow-engine/workflow_engine.js'),'utf8'),oldBytes);
    assert.equal(readdirSync(join(f.home,TOOL)).some(name=>name.startsWith('.compiled-modules-')),false);
  } finally { await f.done(); }
});

test('changed compiler path configuration invalidates and rebuilds the ordinary cohort', async () => {
  const f = fixture();
  try {
    const first = await f.run().ended;
    assert.equal(first.code, 0, first.output);
    const previous = JSON.parse(readFileSync(join(f.built, 'fingerprint.json'), 'utf8'));
    const config = join(f.home, BUILD, 'shared-cargo-target.mjs');
    const before = readFileSync(config, 'utf8');
    const after = before.replace("'/checkouts'", "'/checkout-sources'");
    assert.notEqual(after, before, 'the fixture changes an actual compiler path option');
    writeFileSync(config, after);
    const stale = await f.run(['--input-type=module', '-e', `import assert from 'node:assert/strict';import{committedModulesCurrent}from'./${BUILD}/compiled-modules.mjs';assert.equal(await committedModulesCurrent(),false);`], { FAKE_METADATA_FAIL: '1' }).ended;
    assert.equal(stale.code, 0, stale.output);
    const rebuilt = await f.run(undefined, { FAKE_GENERATION: 'B' }).ended;
    assert.equal(rebuilt.code, 0, rebuilt.output);
    assert.notEqual(JSON.parse(readFileSync(join(f.built, 'fingerprint.json'), 'utf8')).fingerprint, previous.fingerprint);
    assert.equal(f.log().length, 2 * perBuild, 'the normal owner recompiles after only compiler configuration changed');
    assert.match(readFileSync(join(f.built, 'workflow-engine/workflow_engine.js'), 'utf8'), /"B"/);
  } finally { await f.done(); }
});

