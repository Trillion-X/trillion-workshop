import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureServiceUsagePricing, pinServiceResourceTerms, serviceUsageResources } from '../../shared-code/src/service-resource-pricing.mjs';
// Consumer test uses the real Workshop functions and pricing rules. The pricing tool reads no store since b5d578ebea
// (Nov 19 2026): its caller hands in the rows it read (current, rows) and writes back the answer's keep. The runTool
// bound here is that caller over a made-up seller's store, as the person's AI is.
import { manageUsagePricing, priceResourceUsage, usageRecordTypes } from '../../take-payments/do-work/resource-usage.mjs';
function owner(){const records=new Map(),calls=[];
 const newestFirst=type=>[...records].filter(([,row])=>row.type===type).sort(([a],[b])=>b.localeCompare(a)).map(([id,row])=>({id,type:row.type,value:structuredClone(row.value)}));
 const head=ruleId=>{const row=records.get(`${usageRecordTypes.rule}:${encodeURIComponent(ruleId)}`);return row?structuredClone(row.value):null;};
 const priorReceipt=key=>newestFirst(usageRecordTypes.receipt).find(row=>row.value.request_key===key)?.value;
 const manage=input=>{
  const handed=input.action==='list'?{...input,rows:newestFirst(input.versions?usageRecordTypes.ruleVersion:usageRecordTypes.rule)}
   :{...input,current:head(input.rule_id),...(input.request_key&&priorReceipt(input.request_key)?{prior_receipt:priorReceipt(input.request_key)}:{})};
  const{keep=[],...answer}=manageUsagePricing(handed);
  for(const row of keep)records.set(row.id,{type:row.type,value:structuredClone(row.value)});
  return answer;
 };
 const runTool=async(id,input)=>{calls.push({id,input});if(id==='tool:manage-usage-pricing')return manage(input);if(id==='tool:price-resource-usage')return priceResourceUsage(input);throw Error('unexpected tool');};return{runTool,records,calls};
}
const at='2026-10-31T12:00:00Z';
test('new source-read contracts explicitly include zero by default and never claim a funding receipt',async()=>{
 const o=owner();const [term]=await pinServiceResourceTerms({runTool:o.runTool,resource_ids:['resource:source-bytes'],at});
 assert.deepEqual(term.allowance,{included_units:'0',unit:'source-byte',funding_ref:null});
 assert.equal(term.markup_bps,'3000');
});
test('new source-byte purchases receive +30% through actual saved configuration owner',async()=>{const o=owner();const terms=await pinServiceResourceTerms({runTool:o.runTool,resource_ids:['resource:source-bytes'],at});assert.equal(terms[0].markup_bps,'3000');assert.match(terms[0].rule_ref,/usage-default/);await ensureServiceUsagePricing(o.runTool);assert.equal(o.calls.filter(x=>x.input.action==='save').length,1);assert.ok(serviceUsageResources().some(x=>x.id==='resource:source-bytes'));});
test('purchased terms stay frozen while future resource, plan and customer rules tune independently',async()=>{const o=owner();const input={runTool:o.runTool,resource_ids:['resource:source-bytes'],at};const old=await pinServiceResourceTerms(input);for(const[id,scope,markup_percent]of[['resource',{resource_id:'resource:source-bytes'},'20'],['plan',{plan_id:'plan:one'},'40'],['client',{client_id:'client:one'},'15']])await o.runTool('tool:manage-usage-pricing',{action:'save',rule_id:id,expected_version:0,request_key:id,rule:{id,scope,markup_percent,effective_at:at}});assert.equal((await pinServiceResourceTerms(input))[0].markup_bps,'2000');assert.equal((await pinServiceResourceTerms({...input,plan_id:'plan:one'}))[0].markup_bps,'4000');assert.equal((await pinServiceResourceTerms({...input,plan_id:'plan:one',client_id:'client:one'}))[0].markup_bps,'1500');assert.equal(old[0].markup_bps,'3000');});
test('failed or malformed reads never seed a replacement default or return invented terms',async()=>{let calls=0;await assert.rejects(ensureServiceUsagePricing(async()=>{calls++;throw Error('owner unavailable');}),/unavailable/);assert.equal(calls,1);await assert.rejects(ensureServiceUsagePricing(async()=>({})),/did not prove/);const o=owner();await ensureServiceUsagePricing(o.runTool);await assert.rejects(pinServiceResourceTerms({runTool:async(id,input)=>id==='tool:price-resource-usage'?{terms:{}}:o.runTool(id,input),resource_ids:['r'],at}),/exact purchased/);});

test('a seller existing default is used without adding a conflicting bundled default',async()=>{const o=owner();await o.runTool('tool:manage-usage-pricing',{action:'save',rule_id:'existing-default',expected_version:0,request_key:'old-default',rule:{id:'existing-default',scope:{},effective_at:at,markup_percent:'25'}});const terms=await pinServiceResourceTerms({runTool:o.runTool,resource_ids:['resource:source-bytes'],at});assert.equal(terms[0].markup_bps,'2500');assert.equal(o.calls.filter(x=>x.input.action==='save').length,1);});
test('a retirement dated later still prices the purchase time from the listed rule versions, and the pricing tool is handed them',async()=>{const o=owner();const base={runTool:o.runTool,resource_ids:['resource:source-bytes'],at};const rule=await ensureServiceUsagePricing(o.runTool);await o.runTool('tool:manage-usage-pricing',{action:'delete',rule_id:rule.id,expected_version:rule.version,effective_at:'2026-12-01T00:00:00Z',request_key:'retire-later'});const priced=await pinServiceResourceTerms(base);assert.equal(priced[0].markup_bps,'3000');const handed=o.calls.filter(x=>x.id==='tool:price-resource-usage').at(-1).input;assert.equal(handed.rules.length,2);assert.ok(handed.rules.every(r=>r.version_ref));assert.ok(o.calls.some(x=>x.input.action==='list'&&x.input.versions===true));});
