// Source program projection uses the existing committed-tree layout walk, not a second dependency list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempFolder } from '../test-helpers/temp-folder.mjs';
import { toolRowFindings, programUsesByRow, programUsesFromFindings } from '../test-helpers/tool-row-imports.mjs';

function fixture() {
  const repo = tempFolder(join(tmpdir(), 'source-program-uses-'));
  const put = (file, content) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), typeof content === 'string' ? content : JSON.stringify(content));
  };
  const pinned = { search: 'example' };
  const invoke = {kind:'container', run:['node','do-work/entry.mjs'], workdir:'/opt/user',
    files:{package_files:[{package:'user', paths:['do-work'], at:'/opt/user'},
      {package:'helper',paths:['read-data'],at:'/opt/helper'}]}};
  const row = (id, changes={}) => ({payload:{kind:'ai-tool-descriptor',id,status:'live',invoke:{...invoke,...changes}}});
  put('tools/user/what-this-tool-does-and-how-to-run-it.json',{records:[
    row('tool:user'), row('tool:explicit',{programs:{probe:pinned}}),
    row('tool:export-entry',{run:['node','/opt/records-door/do-work/run-an-export.mjs','do-work/exported.mjs','go'],
      files:{package_files:[{package:'records-door',paths:['do-work/run-an-export.mjs'],at:'/opt/records-door'},
        {package:'user',paths:['do-work'],at:'/opt/user'}]},
      by_input:{input:'operation',variants:{normal:{},unmounted:{files:{package_files:[{package:'records-door',paths:['do-work/run-an-export.mjs'],at:'/opt/records-door'}]}}}}}),
    row('tool:function-entry',{run:['node','/opt/workflows/do-work/run-a-function.mjs','do-work/exported.mjs','go'],
      files:{package_files:[{package:'workflows',paths:['do-work/run-a-function.mjs'],at:'/opt/workflows'},
        {package:'user',paths:['do-work'],at:'/opt/user'}]}}),
    row('tool:fake-export-runner',{run:['node','do-work/run-an-export.mjs','do-work/exported.mjs','go']}),
    row('tool:absolute-import',{run:['node','do-work/absolute.mjs']}),
    row('tool:absolute-import-variant',{run:['node','do-work/absolute.mjs'],
      by_input:{input:'operation',variants:{normal:{},restricted:{files:{package_files:[
        {package:'user',paths:['do-work/absolute.mjs'],at:'/opt/user'},
        {package:'helper',paths:['read-data/absolute.mjs'],at:'/opt/helper'},
      ]}}}}}),
    row('tool:code-url',{run:['node','do-work/code-url.mjs'],files:{package_files:[{package:'user',paths:['do-work/code-url.mjs'],at:'/opt/user'}]}}),
    row('tool:argument-only',{run:['echo','do-work/common.cjs']}),
    row('tool:eval-argument',{run:['node','--eval','console.log(process.argv[1])','do-work/common.cjs']}),
    row('tool:preload-argument',{run:['node','--require','do-work/common.cjs','do-work/entry.mjs']}),
    row('tool:non-code-entry',{run:['node','do-work/data','do-work/common.cjs']}),
    row('tool:node-file-flags',{run:['node','--no-warnings','--enable-source-maps','--','do-work/common.cjs']}),
    row('tool:commonjs',{run:['node','do-work/common.cjs']}),
    row('tool:shared-node-alias',{run:['/usr/local/bin/node','do-work/common.cjs']}),
    row('tool:unknown-node-path',{run:['/private/bin/node','do-work/common.cjs']}),
    row('tool:overridden-node-alias',{run:['/usr/local/bin/node','do-work/common.cjs'],programs:{'/usr/local/bin/node':pinned}}),
    row('tool:overridden-node-direct',{run:['node','do-work/common.cjs'],programs:{node:{search:'another-runner',fixed_arguments:['--eval','0']}}}),
    row('tool:removed-program-map',{run:['node','do-work/common.cjs'],programs:null}),
    row('tool:removed-alias-program-map',{run:['/usr/local/bin/node','do-work/common.cjs'],programs:null}),
    row('tool:ambiguous-js',{run:['node','do-work/common.js']}),
    row('tool:conditional',{programs_named_by_input:true}),
    row('tool:variant',{by_input:{variants:{}}}),
    row('tool:variant-real',{by_input:{input:'operation',variants:{
      primary:{},
      alternate:{run:['node','do-work/alternate.mjs']},
      explicit:{programs:{probe:pinned}},
      denied:{programs_named_by_input:true},
      missing:{files:{package_files:[{package:'user',paths:['do-work/entry.mjs'],at:'/opt/user'}]}},
      removed:{files:null},
      noncontainer:{kind:'on-your-computer'},
    }}}),
    row('tool:relocated',{workdir:'/opt/parts/user',files:{package_files:[{package:'user',paths:['.'],at:'/opt/parts/user'}, {package:'helper',paths:['read-data'],at:'/opt/parts/helper'}]}}),
  ]});
  put('package.json',{name:'fixture-workshop'});
  put('tools/user/do-work/entry.mjs', "import 'fixture-workshop/tools/helper/read-data/own.mjs';\nimport { go } from '../../helper/read-data/helper.mjs';\nimport type { T } from './types.ts';\nif (flag) await import('./lazy.mjs');\nif (flag) await import('../../helper/read-data/helper.mjs');\ngo();\nif (flag) await import(new URL(chosenModule, import.meta.url).href);");
  put('tools/helper/read-data/helper.mjs', "import {execFileSync} from 'node:child_process';\nexecFileSync('probe', []); execFileSync('unknown', []); execFileSync(chosen, []); if (flag) execFileSync('optional', []); export const go = () => execFileSync('function-probe', []); export function unused() { execFileSync('unused-export', []); }");
  put('tools/helper/read-data/own.mjs', "import {execFileSync} from 'node:child_process';\nexecFileSync('own-probe', []);");
  put('tools/user/do-work/lazy.mjs', "import './lazy-child.mjs';\nimport {execFileSync} from 'node:child_process';\nexecFileSync('lazy', []);");
  put('tools/user/do-work/lazy-child.mjs', "import {execFileSync} from 'node:child_process';\nexecFileSync('lazy-child', []);");
  put('tools/user/do-work/absolute.mjs', "import '/opt/helper/read-data/absolute.mjs'; import '/opt/hidden/do-work/hidden.mjs';");
  put('tools/helper/read-data/absolute.mjs', "import {execFileSync} from 'node:child_process'; execFileSync('absolute-probe', []);");
  put('tools/hidden/do-work/hidden.mjs', "import {execFileSync} from 'node:child_process'; execFileSync('hidden-probe', []);");
  for (const ext of ['cjs','js']) put('tools/user/do-work/common.'+ext, "const {spawnSync}=require('node:child_process'); spawnSync('common-probe', []); if (flag) spawnSync('optional', []);");
  put('tools/user/do-work/code-url.mjs', "import {fileURLToPath} from 'node:url'; import {spawn} from 'node:child_process'; const child=fileURLToPath(new URL('../../child/do-work/entry.mjs', import.meta.url)); if (flag) spawn(process.execPath,[child]); // new URL('../../child/do-work/unrelated.mjs', import.meta.url)\n");
  put('tools/child/do-work/entry.mjs', "import './helper.mjs'; import {spawnSync} from 'node:child_process'; spawnSync('probe', []);");
  put('tools/child/do-work/helper.mjs', "export const helper=true;");
  put('tools/child/do-work/unrelated.mjs', "export const unrelated=true;");
  put('tools/user/do-work/alternate.mjs', "import {execFileSync} from 'node:child_process';\nexecFileSync('alternate-probe', []);");
  put('tools/records-door/do-work/run-an-export.mjs', "const [file, name] = process.argv.slice(2); const fn = (await import(file))[name]; await fn();");
  put('tools/workflows/do-work/run-a-function.mjs', "const [file, name] = process.argv.slice(2); const fn = (await import(file))[name]; await fn();");
  put('tools/user/do-work/run-an-export.mjs', "export const unrelated = true;");
  put('tools/user/do-work/exported.mjs', "import {execFileSync} from 'node:child_process'; execFileSync('export-load', []); export function go() { execFileSync('export-call', []); } export function unused() { execFileSync('unused-export', []); }");
  put('tools/user/do-work/unrelated.mjs', "import {execFileSync} from 'node:child_process';\nexecFileSync('unrelated', []);");
  put('tools/user/do-work/types.ts', "import {execFileSync} from 'node:child_process';\nexecFileSync('type-only', []);\nexport type T=string;");
  put('test-helpers/tool-row-imports.json',{provided_by_the_system:[]});
  put('package-lock.json',{packages:{}});
  put('pinned-files.json',{programs:{node:pinned,'/usr/local/bin/node':{same_as:'node'},probe:pinned,'common-probe':pinned,'absolute-probe':pinned,'hidden-probe':pinned,'own-probe':pinned,'function-probe':pinned,'unused-export':pinned,optional:pinned,lazy:pinned,'lazy-child':pinned,unrelated:pinned,'type-only':pinned,'alternate-probe':pinned,'export-load':pinned,'export-call':pinned},packages:{}});
  const git = args => execFileSync('git',['-C',repo,...args],{env:{...process.env,GIT_AUTHOR_NAME:'check',GIT_AUTHOR_EMAIL:'check@example.test',GIT_COMMITTER_NAME:'check',GIT_COMMITTER_EMAIL:'check@example.test'}}).toString();
  git(['init','-q']); git(['add','-A']); git(['commit','-qm','fixture']);
  return repo;
}

test('source references follow actual entry imports; unused neighbors and type-only imports cannot add programs', () => {
  const repo=fixture();
  const {results}=toolRowFindings({repo,discoverPrograms:true});
  const row=results.find(row=>row.id==='tool:user');
  assert.deepEqual(row.programReferences.uses,['own-probe','probe']);
  assert.deepEqual(row.programReferences.refs.map(({source,name,deferred})=>({source,name,deferred})),[
    {source:'tools/user/do-work/entry.mjs',name:null,deferred:'computed-module'},
    {source:'tools/helper/read-data/helper.mjs',name:'probe',deferred:null},
    {source:'tools/helper/read-data/helper.mjs',name:'unknown',deferred:'no-shared-program-pin'},
    {source:'tools/helper/read-data/helper.mjs',name:null,deferred:'computed-executable'},
    {source:'tools/helper/read-data/helper.mjs',name:'optional',deferred:'conditional-executable'},
    {source:'tools/helper/read-data/helper.mjs',name:'function-probe',deferred:'conditional-executable'},
    {source:'tools/helper/read-data/helper.mjs',name:'unused-export',deferred:'conditional-executable'},
    {source:'tools/helper/read-data/own.mjs',name:'own-probe',deferred:null},
    {source:'tools/user/do-work/lazy.mjs',name:'lazy',deferred:'conditional-module'},
    {source:'tools/user/do-work/lazy-child.mjs',name:'lazy-child',deferred:'conditional-module'},
  ]);
  // An explicit pin overrides only its own name, not another independently reached source requirement.
  assert.deepEqual(results.find(row=>row.id==='tool:explicit').programReferences.uses,['own-probe']);
  for (const id of ['tool:conditional','tool:variant'])
    assert.deepEqual(results.find(row=>row.id===id).programReferences.uses,[]);
  const inputSelected = results.find(row=>row.id==='tool:conditional').programReferences;
  assert.deepEqual(inputSelected.uses,[]);
  assert.ok(inputSelected.refs.some(ref=>ref.name==='probe' && ref.deferred==='input-selected-program' && ref.source==='tools/helper/read-data/helper.mjs' && Number.isInteger(ref.start)));
  assert.ok(inputSelected.refs.some(ref=>ref.name==='own-probe' && ref.deferred==='input-selected-program'));
  assert.ok(inputSelected.refs.some(ref=>ref.name==='unknown' && ref.deferred==='no-shared-program-pin'));
  assert.ok(inputSelected.refs.some(ref=>ref.name===null && ref.deferred==='computed-executable'));
  assert.ok(inputSelected.refs.every(ref=>ref.deferred), 'source evidence must not expand the input-selected executable ceiling');
  const relocated = results.find(row=>row.id==='tool:relocated');
  assert.deepEqual(relocated.programReferences.uses,['own-probe','probe']);
  assert.deepEqual(relocated.programReferences.refs,row.programReferences.refs);
  const variants = results.find(row=>row.id==='tool:variant-real').programReferences;
  assert.deepEqual(variants.uses,[]);
  assert.deepEqual(Object.fromEntries(Object.entries(variants.variants).map(([name, result])=>[name,result.uses])),{
    primary:['own-probe','probe'],alternate:['alternate-probe'],explicit:['own-probe'],denied:[],missing:[],removed:[],noncontainer:[],
  });
  assert.ok(variants.variants.alternate.refs.some(ref=>ref.source==='tools/user/do-work/alternate.mjs' && ref.name==='alternate-probe'));
  assert.deepEqual(variants.variants.denied.refs,inputSelected.refs);
  assert.deepEqual(variants.variants.denied.uses,[]);
  assert.deepEqual(programUsesFromFindings(results), programUsesByRow({repo}));
  const exported = results.find(row=>row.id==='tool:export-entry').programReferences.variants;
  assert.deepEqual(exported.normal.uses,['export-load']);
  assert.deepEqual(exported.unmounted.uses,[]);
  assert.ok(exported.normal.refs.some(ref=>ref.source==='tools/user/do-work/exported.mjs' && ref.name==='export-load' && !ref.deferred));
  assert.ok(exported.normal.refs.some(ref=>ref.name==='export-call' && ref.deferred==='conditional-executable'));
  assert.ok(exported.normal.refs.some(ref=>ref.name==='unused-export' && ref.deferred==='conditional-executable'));
  assert.ok(!exported.unmounted.refs.some(ref=>ref.source==='tools/user/do-work/exported.mjs'));
  assert.deepEqual(results.find(row=>row.id==='tool:fake-export-runner').programReferences.uses,[]);
  const absoluteRow = results.find(row=>row.id==='tool:absolute-import');
  const absolute = absoluteRow.programReferences;
  // The existing package-files owner automatically includes exact source imports in the base layout.
  // Test that layout, rather than treating an absent authored mount as an absent published mount.
  assert.ok(absoluteRow.items.some(item=>item.package==='hidden' && item.at==='/opt/hidden'));
  assert.deepEqual(absolute.uses,['absolute-probe','hidden-probe']);
  assert.ok(absolute.refs.some(ref=>ref.source==='tools/helper/read-data/absolute.mjs' && ref.name==='absolute-probe' && !ref.deferred));
  const absoluteVariants = results.find(row=>row.id==='tool:absolute-import-variant').programReferences.variants;
  assert.deepEqual(absoluteVariants.normal.uses,['absolute-probe','hidden-probe']);
  assert.deepEqual(absoluteVariants.restricted.uses,['absolute-probe']);
  assert.ok(!absoluteVariants.restricted.refs.some(ref=>ref.source==='tools/hidden/do-work/hidden.mjs'), 'an unmounted absolute module adds no executable');
  const workflow = results.find(row=>row.id==='tool:function-entry').programReferences;
  assert.deepEqual(workflow.uses,['export-load']);
  assert.ok(workflow.refs.some(ref=>ref.name==='export-call' && ref.deferred==='conditional-executable'));
  const common = results.find(row=>row.id==='tool:commonjs').programReferences;
  assert.deepEqual(common.uses,['common-probe']);
  assert.ok(common.refs.some(ref=>ref.source==='tools/user/do-work/common.cjs' && ref.name==='common-probe' && !ref.deferred && Number.isInteger(ref.start)));
  assert.ok(common.refs.some(ref=>ref.name==='optional' && ref.deferred==='conditional-executable'));
  assert.deepEqual(results.find(row=>row.id==='tool:ambiguous-js').programReferences.uses,[]);
  for (const id of ['tool:argument-only','tool:eval-argument','tool:preload-argument','tool:non-code-entry'])
    assert.deepEqual(results.find(row=>row.id===id).programReferences,{refs:[],uses:[]});
  assert.deepEqual(results.find(row=>row.id==='tool:node-file-flags').programReferences.uses,['common-probe']);
  assert.deepEqual(results.find(row=>row.id==='tool:shared-node-alias').programReferences,common);
  for (const id of ['tool:unknown-node-path','tool:overridden-node-alias','tool:overridden-node-direct','tool:removed-program-map','tool:removed-alias-program-map'])
    assert.deepEqual(results.find(row=>row.id===id).programReferences,{refs:[],uses:[]});
  assert.deepEqual(programUsesByRow({repo}),{'tool:commonjs':['common-probe'],'tool:shared-node-alias':['common-probe'],'tool:node-file-flags':['common-probe'],'tool:absolute-import':['absolute-probe','hidden-probe'],'tool:absolute-import-variant':{normal:['absolute-probe','hidden-probe'],restricted:['absolute-probe']},'tool:function-entry':['export-load'],'tool:export-entry':{normal:['export-load']},'tool:explicit':['own-probe'],'tool:relocated':['own-probe','probe'],'tool:user':['own-probe','probe'],'tool:variant-real':{primary:['own-probe','probe'],alternate:['alternate-probe'],explicit:['own-probe']}});
  assert.deepEqual(programUsesByRow({repo}),programUsesByRow({repo}));
});

test('shared Node pin with fixed arguments does not prove direct file execution', () => {
  const repo=fixture();
  const file=join(repo,'pinned-files.json');
  const manifest=JSON.parse(readFileSync(file,'utf8'));
  manifest.programs.node.fixed_arguments=['--eval','0'];
  writeFileSync(file,JSON.stringify(manifest));
  const git = args => execFileSync('git',['-C',repo,...args],{env:{...process.env,GIT_AUTHOR_NAME:'check',GIT_AUTHOR_EMAIL:'check@example.test',GIT_COMMITTER_NAME:'check',GIT_COMMITTER_EMAIL:'check@example.test'}});
  git(['add','pinned-files.json']); git(['commit','-qm','runner changes argv']);
  const uses=programUsesByRow({repo});
  assert.deepEqual(uses,{});
});


test('exact child script URLs carry source and imports without promoting child execution to an unconditional pin', () => {
  const repo=fixture();
  const row=toolRowFindings({repo,discoverPrograms:true}).results.find(row=>row.id==='tool:code-url');
  const child=row.items.find(item=>item.package==='child' && item.at==='/opt/child');
  assert.ok(child,'the selected child script has a generated package mount');
  assert.deepEqual([...child.paths].sort(),['do-work/entry.mjs','do-work/helper.mjs']);
  assert.deepEqual(row.programReferences.uses,[]);
  assert.ok(!row.programReferences.refs.some(ref=>ref.source==='tools/child/do-work/entry.mjs'));
});

test('an explicit direct runner must match the shared pin exactly before source projection', () => {
  const repo=fixture();
  const file=join(repo,'tools/user/what-this-tool-does-and-how-to-run-it.json');
  const data=JSON.parse(readFileSync(file,'utf8'));
  const manifest=JSON.parse(readFileSync(join(repo,'pinned-files.json'),'utf8'));
  const shared=manifest.programs.node;
  const base=data.records.find(row=>row.payload.id==='tool:commonjs');
  for (const [id, programs] of [
    ['same-direct',{node:{...shared}}],
    ['different-direct',{node:{...shared,search:'different'}}],
    ['changed-arguments',{node:{...shared,fixed_arguments:['--eval','0']}}],
    ['same-explicit-child',{node:{...shared},'common-probe':manifest.programs['common-probe']}],
  ]) data.records.push({...base,payload:{...base.payload,id:'tool:'+id,invoke:{...base.payload.invoke,programs}}});
  writeFileSync(file,JSON.stringify(data));
  const git=args=>execFileSync('git',['-C',repo,...args],{env:{...process.env,GIT_AUTHOR_NAME:'check',GIT_AUTHOR_EMAIL:'check@example.test',GIT_COMMITTER_NAME:'check',GIT_COMMITTER_EMAIL:'check@example.test'}});
  git(['add',file]); git(['commit','-qm','explicit runner evidence']);
  const result=toolRowFindings({repo,discoverPrograms:true}).results;
  const row=id=>result.find(row=>row.id==='tool:'+id).programReferences;
  assert.deepEqual(row('same-direct'),row('commonjs'));
  assert.deepEqual(row('different-direct'),{refs:[],uses:[]});
  assert.deepEqual(row('changed-arguments'),{refs:[],uses:[]});
  assert.deepEqual(row('same-explicit-child').uses,[]);
  assert.ok(row('same-explicit-child').refs.some(ref=>ref.name==='common-probe' && ref.deferred===null));
});


test('ESM file resolution never turns a guessed extension or directory index into an eager pin', () => {
  const repo=fixture();
  const file=join(repo,'tools/user/what-this-tool-does-and-how-to-run-it.json');
  const data=JSON.parse(readFileSync(file,'utf8'));
  const base=data.records.find(row=>row.payload.id==='tool:user');
  const put=(relative,content)=>{
    const place=join(repo,relative);
    mkdirSync(dirname(place),{recursive:true});
    writeFileSync(place,content);
  };
  data.records.push({...base,payload:{...base.payload,id:'tool:exact-esm-address',invoke:{...base.payload.invoke,run:['node','do-work/exact-esm-address.mjs']}}});
  put('tools/user/do-work/exact-esm-address.mjs',"import './guessed'; import './folder'; import './exact.mjs';");
  put('tools/user/do-work/guessed.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('probe', []);");
  put('tools/user/do-work/folder/index.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('hidden-probe', []);");
  put('tools/user/do-work/exact.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('own-probe', []);");
  writeFileSync(file,JSON.stringify(data));
  const git=args=>execFileSync('git',['-C',repo,...args],{env:{...process.env,GIT_AUTHOR_NAME:'check',GIT_AUTHOR_EMAIL:'check@example.test',GIT_COMMITTER_NAME:'check',GIT_COMMITTER_EMAIL:'check@example.test'}});
  git(['add','-A']); git(['commit','-qm','exact ESM addresses']);
  assert.throws(()=>execFileSync(process.execPath,[join(repo,'tools/user/do-work/exact-esm-address.mjs')],{stdio:'pipe'}),error=>String(error.stderr).includes('ERR_MODULE_NOT_FOUND'));
  const result=toolRowFindings({repo,discoverPrograms:true}).results.find(row=>row.id==='tool:exact-esm-address').programReferences;
  assert.deepEqual(result.uses,['own-probe']);
  assert.ok(result.refs.some(ref=>ref.source==='tools/user/do-work/exact.mjs' && ref.name==='own-probe' && !ref.deferred));
  for (const specifier of ['./guessed','./folder'])
    assert.ok(result.refs.some(ref=>ref.specifier===specifier && ref.deferred==='module-address-not-proven'));
  assert.ok(!result.refs.some(ref=>ref.name==='probe' || ref.name==='hidden-probe'));
});

test('publisher rejects missing, deferred, invalid-span and wrong-variant source provenance', () => {
  const ref={name:'probe',source:'tools/user/do-work/entry.mjs',start:4,end:9,deferred:null};
  const selected={uses:['probe'],refs:[ref]};
  const row=programReferences=>[{id:'tool:example',programReferences}];
  assert.deepEqual(programUsesFromFindings(row(selected)),{'tool:example':['probe']});
  for(const refs of [[],[{...ref,deferred:'conditional-executable'}],[{...ref,end:4}],[{...ref,source:''}],[{...ref,name:'other'}]])
    assert.throws(()=>programUsesFromFindings(row({...selected,refs})),/no eager source provenance/);
  assert.throws(()=>programUsesFromFindings(row({uses:[],refs:[],variants:{normal:selected,other:{...selected,refs:[]}}})),/tool:example\/other: source program use probe has no eager source provenance/);
  assert.deepEqual(programUsesFromFindings(row({uses:[],refs:[],variants:{normal:selected,other:{uses:[],refs:[{...ref,deferred:'conditional-module'}]}}})),{'tool:example':{normal:['probe']}});
});


test('ESM URL resolution projects only the actual decoded mounted file and rejects invalid encoded separators', () => {
  const repo=fixture();
  const file=join(repo,'tools/user/what-this-tool-does-and-how-to-run-it.json');
  const data=JSON.parse(readFileSync(file,'utf8'));
  const base=data.records.find(row=>row.payload.id==='tool:user');
  data.records.push({...base,payload:{...base.payload,id:'tool:encoded-esm-address',invoke:{...base.payload.invoke,run:['node','do-work/encoded-esm-address.mjs']}}});
  const put=(name,source)=>writeFileSync(join(repo,'tools/user/do-work',name),source);
  put('encoded-esm-address.mjs',"import './encoded%2Fseparator.mjs'; import './space%20name.mjs'; import 'file:///opt/user/do-work/url-target.mjs'; import './exact-address.mjs';");
  put('encoded%2Fseparator.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('probe', []);");
  put('space%20name.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('hidden-probe', []);");
  put('space name.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('absolute-probe', []); export const actual=true;");
  put('url-target.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('common-probe', []);");
  put('exact-address.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('own-probe', []);");
  writeFileSync(file,JSON.stringify(data));
  const git=args=>execFileSync('git',['-C',repo,...args],{env:{...process.env,GIT_AUTHOR_NAME:'check',GIT_AUTHOR_EMAIL:'check@example.test',GIT_COMMITTER_NAME:'check',GIT_COMMITTER_EMAIL:'check@example.test'}});
  git(['add','-A']); git(['commit','-qm','encoded ESM addresses']);
  assert.throws(()=>execFileSync(process.execPath,[join(repo,'tools/user/do-work/encoded-esm-address.mjs')],{stdio:'pipe'}),error=>String(error.stderr).includes('ERR_INVALID_MODULE_SPECIFIER'));
  const resolved=execFileSync(process.execPath,['--input-type=module','-e',"import {fileURLToPath} from 'node:url'; console.log(fileURLToPath(import.meta.resolve('./space%20name.mjs')));"],{cwd:join(repo,'tools/user/do-work'),encoding:'utf8'}).trim();
  assert.equal(resolved,realpathSync(join(repo,'tools/user/do-work/space name.mjs')));
  const result=toolRowFindings({repo,discoverPrograms:true}).results.find(row=>row.id==='tool:encoded-esm-address').programReferences;
  assert.deepEqual(result.uses,['absolute-probe','common-probe','own-probe']);
  assert.ok(result.refs.some(ref=>ref.specifier==='./encoded%2Fseparator.mjs' && ref.deferred==='module-address-not-proven' && Number.isInteger(ref.start)));
  assert.ok(result.refs.some(ref=>ref.source==='tools/user/do-work/space name.mjs' && ref.name==='absolute-probe' && !ref.deferred));
  assert.ok(result.refs.some(ref=>ref.source==='tools/user/do-work/url-target.mjs' && ref.name==='common-probe' && !ref.deferred));
  assert.ok(!result.refs.some(ref=>ref.name==='probe' || ref.name==='hidden-probe'));
});


test('package-scope aliases retain source provenance without assuming the repository mapping is installed', () => {
  const repo=fixture();
  const file=join(repo,'tools/user/what-this-tool-does-and-how-to-run-it.json');
  const data=JSON.parse(readFileSync(file,'utf8'));
  const base=data.records.find(row=>row.payload.id==='tool:user');
  data.records.push({...base,payload:{...base.payload,id:'tool:package-scope-address',invoke:{...base.payload.invoke,run:['node','do-work/package-scope-address.mjs']}}});
  const put=(name,source)=>writeFileSync(join(repo,'tools/user/do-work',name),source);
  writeFileSync(join(repo,'package.json'),JSON.stringify({name:'fixture-workshop',imports:{'#chosen':{node:'./tools/user/do-work/actual-package.mjs',default:'./tools/user/do-work/other-package.mjs'}}}));
  put('package-scope-address.mjs',"import '#chosen'; if (flag) await import('#missing'); import './exact-package.mjs';");
  put('actual-package.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('probe', []);");
  put('other-package.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('hidden-probe', []);");
  put('exact-package.mjs',"import {execFileSync} from 'node:child_process'; execFileSync('own-probe', []);");
  writeFileSync(file,JSON.stringify(data));
  const git=args=>execFileSync('git',['-C',repo,...args],{env:{...process.env,GIT_AUTHOR_NAME:'check',GIT_AUTHOR_EMAIL:'check@example.test',GIT_COMMITTER_NAME:'check',GIT_COMMITTER_EMAIL:'check@example.test'}});
  git(['add','-A']); git(['commit','-qm','package scope addresses']);
  const resolved=execFileSync(process.execPath,['--input-type=module','-e',"import {fileURLToPath} from 'node:url'; console.log(fileURLToPath(import.meta.resolve('#chosen')));"],{cwd:join(repo,'tools/user/do-work'),encoding:'utf8'}).trim();
  assert.equal(resolved,realpathSync(join(repo,'tools/user/do-work/actual-package.mjs')));
  const result=toolRowFindings({repo,discoverPrograms:true}).results.find(row=>row.id==='tool:package-scope-address').programReferences;
  assert.deepEqual(result.uses,['own-probe']);
  for (const specifier of ['#chosen','#missing'])
    assert.ok(result.refs.some(ref=>ref.source==='tools/user/do-work/package-scope-address.mjs' && ref.specifier===specifier && ref.deferred==='module-address-not-proven' && Number.isInteger(ref.start) && ref.end>ref.start));
  assert.ok(!result.refs.some(ref=>ref.name==='probe' || ref.name==='hidden-probe'));
});


test('escaped child-process module literals retain decoded executable provenance', () => {
  const repo=fixture();
  const file=join(repo,'tools/user/what-this-tool-does-and-how-to-run-it.json');
  const data=JSON.parse(readFileSync(file,'utf8'));
  const base=data.records.find(row=>row.payload.id==='tool:user');
  for (const [id, entry, source] of [
    ['escaped-esm','escaped-esm.mjs',"import {execFileSync} from 'node:child\\u005fprocess'; execFileSync('probe', []);"],
    ['escaped-cjs','escaped-cjs.cjs',"const {execFileSync}=require('child\\x5fprocess'); execFileSync('common-probe', []);"],
  ]) {
    data.records.push({...base,payload:{...base.payload,id:'tool:'+id,invoke:{...base.payload.invoke,run:['node','do-work/'+entry]}}});
    writeFileSync(join(repo,'tools/user/do-work',entry),source);
    assert.ok(!source.includes('child_process'));
  }
  writeFileSync(file,JSON.stringify(data));
  const git=args=>execFileSync('git',['-C',repo,...args],{env:{...process.env,GIT_AUTHOR_NAME:'check',GIT_AUTHOR_EMAIL:'check@example.test',GIT_COMMITTER_NAME:'check',GIT_COMMITTER_EMAIL:'check@example.test'}});
  git(['add','-A']); git(['commit','-qm','escaped child process module addresses']);
  assert.equal(execFileSync(process.execPath,['--input-type=module','-e',"import {execFileSync} from 'node:child\\u005fprocess'; console.log(typeof execFileSync);"],{encoding:'utf8'}).trim(),'function');
  assert.equal(execFileSync(process.execPath,['-e',"console.log(typeof require('child\\x5fprocess').execFileSync);"],{encoding:'utf8'}).trim(),'function');
  const results=toolRowFindings({repo,discoverPrograms:true}).results;
  for (const [id, name, entry] of [['escaped-esm','probe','escaped-esm.mjs'],['escaped-cjs','common-probe','escaped-cjs.cjs']]) {
    const result=results.find(row=>row.id==='tool:'+id).programReferences;
    assert.deepEqual(result.uses,[name]);
    assert.ok(result.refs.some(ref=>ref.source==='tools/user/do-work/'+entry && ref.name===name && ref.deferred===null && ref.end>ref.start));
  }
});
