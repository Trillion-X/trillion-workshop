#!/usr/bin/env python3
"""No-inference canonical preflight for a completed source-bound request batch."""
import argparse
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

ROOT=Path(__file__).resolve().parent
sys.path.insert(0,str(ROOT))
spec=importlib.util.spec_from_file_location("source_bound_composer",ROOT/"compose-source-bound-review.py")
composer=importlib.util.module_from_spec(spec); spec.loader.exec_module(composer)
def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--composition-data",required=True)
    ap.add_argument("--composition-report",required=True)
    ap.add_argument("--batch-dir",required=True)
    ap.add_argument("--output",required=True)
    ap.add_argument("--jobs",type=int,default=1)
    args=ap.parse_args()
    if not 1 <= args.jobs <= 8: raise composer.Refused("--jobs must be between 1 and 8")
    data=json.loads(composer.read_file(args.composition_data,16*1024*1024))
    comp=json.loads(composer.read_file(args.composition_report,64*1024*1024))
    if comp.get("schema") != "source-bound-review-composition-report-v1": raise composer.Refused("unsupported composition report")
    if comp.get("composition_data_identity") != "blake3:"+composer.b3(composer.read_file(args.composition_data,16*1024*1024)):
        raise composer.Refused("composition report is stale for current composition DATA")
    covered={x["request_id"] for x in comp["request_coverage"]}
    seen=set(); queued=[]
    for item in comp["batches"]:
        path=Path(args.batch_dir)/item["path"]
        batch=json.loads(composer.read_file(path,16*1024*1024))
        if batch.get("schema") != "local-classifier-diagnostic-v1" or len(batch.get("requests",[]))>256: raise composer.Refused("batch exceeds diagnostic request bound or has unsupported schema")
        ids={x["id"] for x in batch["requests"]}
        if len(ids)!=len(batch["requests"]) or seen.intersection(ids): raise composer.Refused("batch request identities are duplicated")
        if ids != set(item["request_ids"]): raise composer.Refused("batch bytes differ from composition request index")
        seen.update(ids)
        queued.append((item,path,len(ids)))
    if seen != covered: raise composer.Refused("preflight did not account for every composed request")
    def run_canonical(entry):
        item,path,count=entry
        checked=subprocess.run([sys.executable,str(composer.FINE_TUNE_DO_WORK/"diagnose-local-classifier.py"),"--data",str(path)],
                               capture_output=True,text=True,check=True,timeout=1800)
        identity=json.loads(checked.stdout)
        if identity.get("inference_performed") is not False or identity.get("request_count") != count: raise composer.Refused("canonical diagnostic did not return complete no-inference preflight")
        return {"path":item["path"],"batch_identity":identity["input_identity"],"request_count":identity["request_count"],"question_count":identity["question_count"],"request_field_identities":identity["request_fields"],"source_identity":identity["source_identity"],"decider_runtime_source":identity["decider_runtime_source"],"base_identity":identity["base_identity"],"inference_performed":False,"model_weights_loaded":False}
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        results=list(pool.map(run_canonical,queued))
    report={"schema":"source-bound-review-preflight-v1","composition_data_identity":comp["composition_data_identity"],"composition_request_count":comp["request_count"],"covered_request_count":len(seen),"batch_count":len(results),"batches":results,"inference_performed":False,"model_weights_loaded":False,"note":"Structural and source identity preflight only. It assigns no verdict and qualifies no reviewer, semantic accuracy, or author voice."}
    composer.write_private(args.output,report)
    print(json.dumps({"state":"preflight-passed","request_count":len(seen),"batch_count":len(results),"inference_performed":False,"model_weights_loaded":False}))

if __name__=="__main__":
    try: main()
    except Exception as e:
        print(json.dumps({"state":"refused","error":str(e)}),file=sys.stderr); raise
