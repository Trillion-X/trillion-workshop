import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectedInstalledRoot } from '../tools/workflows/checks/run-installed-reference-template-correction.mjs';
import * as cli from '../tools/use-your-tools-from-a-shell/do-work/command.mjs';
import settings from '../tools/use-your-tools-from-a-shell/do-work/command.json' with { type: 'json' };
const [output,...extra]=process.argv.slice(2);
assert.ok(isAbsolute(output??'')&&!extra.length);
assert.equal(process.platform,'darwin'); assert.equal(process.arch,'arm64');
const installed=await selectedInstalledRoot();
const config=cli.engineConfigHere();
const persons=realpathSync(config[settings.install.follow.persons_field]);
const matches=[];
for(const entry of readdirSync(persons,{withFileTypes:true})){
 if(!entry.isDirectory())continue;
 const person=join(persons,entry.name);
 const path=join(person,settings.install.follow.own_places,'workshop.json');
 if(!existsSync(path))continue;
 const value=JSON.parse(readFileSync(path,'utf8'));
 if(value.label==='workshop'&&isAbsolute(value.place?.at??'')&&realpathSync(value.place.at)===installed)matches.push(person);
}
assert.equal(matches.length,1,'The actual installed Workshop must identify exactly one person folder.');
const rows=JSON.parse(readFileSync(join(installed,'tools/fill-a-template-without-changing-its-words/what-this-tool-does-and-how-to-run-it.json'),'utf8'));
const row=rows.records.find(r=>r.payload?.id==='tool:check-a-script-keeps-its-word-template').payload;
const spec=row.invoke.programs.python3, pin=spec.fetch['macos-aarch64'];
assert.equal(pin.blake3,'f2a7071462ed27b59d27daec8df408411adb3bae3195feb1791d3b39e982b286');
assert.equal(pin.executable,'bin/python3.12');
const cache=join(matches[0],'tool-programs',pin.blake3);
const executable=join(cache,pin.executable);
function metadata(path){
 try{const own=lstatSync(path),actual=realpathSync(path),stat=statSync(actual);return {path,exists:true,real_path:actual,symlink:own.isSymbolicLink(),file:stat.isFile(),directory:stat.isDirectory(),bytes:stat.size};}
 catch(error){if(error.code==='ENOENT')return {path,exists:false,error_code:error.code};throw error;}
}
const named={executable,framework_companion:resolve(dirname(executable),'../Resources/Python.app/Contents/MacOS/Python'),library:resolve(dirname(executable),'../lib'),site_packages:resolve(dirname(executable),'../lib/python3.12/site-packages')};
const files=Object.fromEntries(Object.entries(named).map(([name,path])=>[name,metadata(path)]));
const report={protocol:'reference-template-python-runtime-layout/1',observed_at:new Date().toISOString(),read_only:true,programs_started:false,installed_root:installed,archive_pin:pin,configured_runtime_programs:pin.runtime_programs??spec.runtime_programs,configured_runtime_read_dirs:pin.runtime_read_dirs??spec.runtime_read_dirs,files};
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
process.stdout.write(JSON.stringify(report)+'\n');
