#!/usr/bin/env python3
"""Compose bounded source-bound Decider requests from caller DATA and Documents readbacks."""
import argparse
from collections import Counter
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys

# The no-inference request planner is the local classifier's own (tools/fine-tune-a-small-model-on-a-persons-rules).
FINE_TUNE_DO_WORK = Path(__file__).resolve().parents[2] / "fine-tune-a-small-model-on-a-persons-rules" / "do-work"
MAX_TOKENS = 4096
MAX_BATCH = 256
PACK_BYTES = 5000

class Refused(ValueError):
    pass

def b3(raw):
    r = subprocess.run(["b3sum", "--no-names"], input=raw, capture_output=True, check=True, timeout=30)
    return r.stdout.decode("ascii").strip()

def read_file(path, limit=32 * 1024 * 1024):
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or not 0 < st.st_size <= limit:
            raise Refused("input is not a bounded nonempty regular file")
        data = bytearray()
        while len(data) <= limit:
            part = os.read(fd, min(1024 * 1024, limit + 1 - len(data)))
            if not part: break
            data.extend(part)
        if len(data) > limit: raise Refused("input exceeds byte bound")
        return bytes(data)
    finally:
        os.close(fd)

def write_private(path, value):
    path = Path(path)
    parent = path.parent.resolve()
    st = parent.stat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise Refused("outputs require a user-owned private directory (0700)")
    raw = (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()
    fd = os.open(parent / path.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        os.write(fd, raw); os.fsync(fd)
        if stat.S_IMODE(os.fstat(fd).st_mode) != 0o600: raise Refused("output mode is not 0600")
    finally:
        os.close(fd)

def source_groups(readback, raw):
    if readback.get("schema") != "documents-markdown-review-readback-v1": raise Refused("unsupported Documents readback")
    if readback.get("source", {}).get("content_identity") != "1f:" + b3(raw): raise Refused("readback is stale for current source bytes")
    if readback.get("source", {}).get("byte_length") != len(raw) or readback.get("parser", {}).get("round_trip") != "passed":
        raise Refused("readback length or round-trip evidence is incomplete")
    groups, visible = readback.get("source_blocks"), readback.get("current_document", {}).get("blocks")
    if not isinstance(groups, list) or not isinstance(visible, list): raise Refused("readback source groups are missing")
    out=[]; last=0
    for ordinal, g in enumerate(groups):
        a,b=g.get("byte_start"),g.get("byte_end")
        if type(a) is not int or type(b) is not int or a < last or b < a or b > len(raw): raise Refused("source span coverage is invalid")
        text=raw[a:b].decode("utf-8")
        if text != g.get("text"): raise Refused("source span does not match maintained raw-group text")
        children=[]
        for vi in g.get("visible_block_indexes", []):
            if type(vi) is not int or not 0 <= vi < len(visible): raise Refused("visible child index is invalid")
            v=visible[vi]
            if v.get("source_block_index") != g.get("token_index"): raise Refused("visible child maps to another raw group")
            children.append({"block_index":vi,"kind":v.get("kind"),"content_identity":v.get("content_identity")})
        out.append({**g,"group_ordinal":ordinal,"visible_children":children})
        last=b
    if not out: raise Refused("readback has no source groups")
    return out

def sections(groups):
    out=[]; active=[]
    for i,g in enumerate(groups):
        if g["token_kind"] == "heading":
            level=len(g["text"]) - len(g["text"].lstrip("#"))
            if not 1 <= level <= 6: raise Refused("invalid maintained heading level")
            while active and active[-1]["level"] >= level: active.pop()
            label=g["text"].lstrip("# ").strip()
            active.append({"level":level,"index":i,"label":label})
            out.append({"heading":g,"level":level,"hierarchy":[x["label"] for x in active],"body":[]})
            for ancestor in active[:-1]:
                next(s for s in out if s["heading"]["group_ordinal"] == groups[ancestor["index"]]["group_ordinal"])["body"].append(g)
        elif active:
            for ancestor in active:
                section=next(s for s in out if s["heading"]["group_ordinal"] == groups[ancestor["index"]]["group_ordinal"])
                section["body"].append(g)
    return out

def load_exact_planner(model_path):
    root=FINE_TUNE_DO_WORK
    sys.path.insert(0,str(root))
    spec=importlib.util.spec_from_file_location("judge_diagnostics_no_inference",root/"diagnose-local-classifier.py")
    diag=importlib.util.module_from_spec(spec); spec.loader.exec_module(diag)
    decider,runtime,tokenizer=diag.tokenizer_only({"model_path":str(model_path)})
    from local_classifier_diagnostics import InputTooLong, plan_request
    def count(state, question, include_ids=False):
        if isinstance(state,dict): state=json.dumps(state,ensure_ascii=False,separators=(",",":"))
        try: _, index, items=plan_request(state,{"q":question},decider,max_tokens=MAX_TOKENS)
        except InputTooLong: return None
        if len(index)!=1 or len(items)!=1: return None
        ids=items[0]["ids"]
        return (len(ids),ids) if include_ids else len(ids)
    return count,runtime,tokenizer

def load_train_criteria(data):
    source=json.loads(read_file(data["train_source_data_path"],16*1024*1024))
    if source.get("dataset_role") != "intentional training supervision, not heldout; split=eval is retained only for maintained validateInput transport":
        raise Refused("criterion source is not the declared intentional TRAIN projection")
    rows={}
    for line in read_file(data["train_rows_path"],64*1024*1024).decode("utf-8").splitlines():
        row=json.loads(line)
        if row.get("schema") != "book-voice-adapter-training-row-v2" or row.get("split") != "train":
            raise Refused("criteria may only be read from explicit TRAIN rows")
        rid=row.get("training_row_id")
        if rid in rows: raise Refused("TRAIN row identity is duplicated")
        rows[rid]=row
    selected={}
    for item in data["criterion_rows"]:
        rid=item["row_id"]; row=rows.get(rid)
        if not row: raise Refused("caller-selected criterion row is absent from TRAIN")
        state=row["state"]
        selected[item["id"]]={"target_kind":item["target_kind"],"question":row["question"],"options":row["options"],"reference_text":state["reference_text"]}
    return selected

def prior_context(groups, target):
    pos=next(i for i,x in enumerate(groups) if x is target)
    prior=groups[max(0,pos-2):pos]
    return ("PRECEDING MANUSCRIPT EXCERPT (earlier in this book; may establish target referents. "
            "It is not the complete earlier book. Do not assume unrelated source chats/reference examples "
            "or following section evidence were introduced to the reader.):\n" +
            ("\n\n".join(x["text"] for x in prior) or "(none)"))

def section_context(hierarchy, chunk, chunk_number, chunk_total, full_group_count, earlier):
    body="\n\n".join(x["text"] for x in chunk) or "(empty section)"
    return (f"{earlier}\n\n"
            f"ADDRESSED HEADING HIERARCHY: {' > '.join(hierarchy)}\n"
            f"SELECTED FOLLOWING SECTION EVIDENCE CHUNK {chunk_number}/{chunk_total} (future text, not already-read knowledge; this is not the complete section when total > 1):\n{body}\n\n"
            f"COMPLETE SECTION RAW-GROUP COUNT: {full_group_count}. Every chunk is required for aggregate whole-section review.")

def case(cases, doc, criterion_id, criterion, state, target_groups, evidence_groups, count, chunk_no=1, chunk_total=1):
    wire_state=json.dumps(state,ensure_ascii=False,separators=(",",":"))
    q={"type":"choice","instructions":criterion["question"],"criteria":criterion["options"]}
    n,token_ids=count(wire_state,q,include_ids=True)
    if n is None or n > MAX_TOKENS: raise Refused("complete request escaped token budget")
    first=target_groups[0] if target_groups else evidence_groups[0]
    rid=f"{doc['id']}:{criterion_id}:g{first['group_ordinal']:04d}:c{chunk_no:03d}"
    spans=[]
    for g in target_groups+evidence_groups:
        spans.append({k:g[k] for k in ("group_ordinal","token_index","token_kind","content_identity","byte_start","byte_end","visible_children")})
    cases.append({"criterion_id":criterion_id,"token_count":n,"chunk_no":chunk_no,"chunk_total":chunk_total,"source_groups":spans,
                  "request":{"id":rid,"adapter_input":{"state":wire_state,"questions":{"q":q}},"input_token_ids":token_ids}})

def scope_status(chunk_count, unassessable_count=0):
    if unassessable_count: return "incomplete_due_unassessable_groups"
    return "single_request_complete_scope" if chunk_count == 1 else "partitioned_evidence_not_whole_scope"

def unsupported_group_record(doc_id, group, reason):
    return {"document":doc_id,"group_ordinal":group["group_ordinal"],"token_kind":group["token_kind"],"reason":reason,
            "assessed":False}

def apply_scope_audit(report, data):
    """Annotate request coverage without implying partitioned evidence is whole-scope review."""
    by_id={x["id"]:x for x in data["documents"]}
    coverage={}
    for doc_id,doc in by_id.items():
        raw=read_file(doc["source_path"]); rb=json.loads(read_file(doc["readback_path"])); groups=source_groups(rb,raw)
        for kind,criterion_ids in doc.get("criterion_ids_by_target_kind",{}).items():
            if len(criterion_ids)!=1: continue
            cid=criterion_ids[0]
            expected=Counter(g["group_ordinal"] for g in groups if g["token_kind"]==kind)
            actual=Counter(span["group_ordinal"] for row in report.get("request_coverage",[])
                           if row.get("criterion_id")==cid and row.get("request_id","").startswith(doc_id+":")
                           for span in row.get("source_groups",[]) if span.get("token_kind")==kind)
            if actual!=expected: raise Refused(f"raw {kind} target coverage is not exactly once for {doc_id}/{cid}")
            coverage[f"{doc_id}:{cid}"]={"token_kind":kind,"raw_groups":sum(expected.values()),"requests":sum(actual.values()),"exactly_once":True}
    report.setdefault("unsupported",[])
    for docrow in report.get("documents",[]):
        doc=by_id[docrow["id"]]
        configured=doc.get("criterion_ids_by_target_kind",{})
        docrow["addressed_heading_count"]=len(docrow.get("sections",[]))
        docrow["heading_request_count_by_criterion"]={cid:sum(len(section.get("aggregate_request_ids_by_criterion",{}).get(cid,[]))
            for section in docrow.get("sections",[])) for cid in configured.get("heading",[])}
        for section in docrow.get("sections",[]):
            section["whole_scope_status_by_criterion"]={}
            for cid,ids in section.get("aggregate_request_ids_by_criterion",{}).items():
                n=len(ids)
                held=sum(1 for item in report.get("unassessable",[]) if item.get("document")==doc["id"] and item.get("criterion")==cid
                         and item.get("group_ordinal") in set(section.get("complete_body_group_ordinals",[])))
                section["whole_scope_status_by_criterion"][cid]={"status":scope_status(n,held),"chunk_count":n,
                    "all_chunks_required":n>1,"unassessable_group_count":held}
        raw=read_file(doc["source_path"]); rb=json.loads(read_file(doc["readback_path"])); groups=source_groups(rb,raw)
        headings=sections(groups)
        covered={g["group_ordinal"] for s in headings for g in s["body"]}
        existing={(x.get("document"),x.get("group_ordinal")) for x in report["unsupported"]}
        for group in groups:
            pair=(doc["id"],group["group_ordinal"])
            if pair in existing: continue
            kind=group["token_kind"]
            if not configured.get(kind):
                report["unsupported"].append(unsupported_group_record(doc["id"],group,"no configured criterion for this raw group kind"))
            elif kind!="heading" and pair[1] not in covered:
                report["unsupported"].append(unsupported_group_record(doc["id"],group,"raw group occurs before the first addressed heading"))
            existing.add(pair)
        docrow["unsupported_kind_counts"]={}
        for item in report["unsupported"]:
            if item.get("document")==doc["id"]:
                kind=item["token_kind"]
                docrow["unsupported_kind_counts"][kind]=docrow["unsupported_kind_counts"].get(kind,0)+1
    report["scope_audit"]={"claim":"literal request coverage only","raw_target_coverage":coverage,
                           "partitioned_sections_require_all_chunks_for_aggregate_review":True,
                           "chunk_results_aggregated_by_this_composer":False,"all_chunk_pass_implies_whole_book_pass":False,
                           "unsupported_groups_are_unassessed":True,"author_voice_qualification":False,
                           "bounded_prior_context":{"raw_groups":2,"may_establish_target_referents":True,
                               "complete_earlier_book_reviewed":False,"global_reader_dependency_review":False}}
    return report

def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--data",required=True); ap.add_argument("--output-dir"); ap.add_argument("--audit-report")
    ap.add_argument("--audited-report-output")
    args=ap.parse_args()
    data_raw=read_file(args.data,16*1024*1024); data=json.loads(data_raw)
    if data.get("schema") != "source-bound-review-composition-v1": raise Refused("unsupported composition DATA")
    if args.audit_report:
        if not args.audited_report_output or args.output_dir: raise Refused("report audit requires --audited-report-output and no --output-dir")
        report=json.loads(read_file(args.audit_report,64*1024*1024))
        if report.get("schema")!="source-bound-review-composition-report-v1": raise Refused("unsupported composition report")
        if report.get("composition_data_identity")!="blake3:"+b3(data_raw): raise Refused("composition report is stale for current DATA")
        write_private(args.audited_report_output,apply_scope_audit(report,data))
        print(json.dumps({"state":"scope-audit-written","unsupported_groups":len(report["unsupported"]),"inference_performed":False,"model_weights_loaded":False}))
        return
    if not args.output_dir: raise Refused("--output-dir is required for request composition")
    criteria=load_train_criteria(data)
    out=Path(args.output_dir); out.mkdir(mode=0o700,parents=True,exist_ok=False); os.chmod(out,0o700)
    count,runtime,tokenizer=load_exact_planner(data["model_path"])
    cases=[]; report={"schema":"source-bound-review-composition-report-v1","documents":[],"unassessable":[],"unsupported":[],"inference_performed":False,"model_weights_loaded":False}
    for doc in data["documents"]:
        raw=read_file(doc["source_path"]); rb=json.loads(read_file(doc["readback_path"])); groups=source_groups(rb,raw); sec=sections(groups)
        dr={"id":doc["id"],"source_identity":"1f:"+b3(raw),"source_bytes":len(raw),"source_raw_group_count":len(groups),"visible_child_count":sum(len(g["visible_children"]) for g in groups),"sections":[],"eligible":{},"unsupported_kind_counts":{}}
        for si,s in enumerate(sec):
            h=s["heading"]; body=s["body"]; section_row={"heading_group_ordinal":h["group_ordinal"],"heading_identity":h["content_identity"],"heading_hierarchy":s["hierarchy"],"complete_body_group_ordinals":[x["group_ordinal"] for x in body],"chunk_count":0}
            for cid in doc["criterion_ids_by_target_kind"].get("heading",[]):
                c=criteria[cid]; chunks=[]; current=[]; current_bytes=0
                for g in body:
                    size=len(g["text"].encode("utf-8"))
                    if current and current_bytes+size>PACK_BYTES:
                        chunks.append(current); current=[]; current_bytes=0
                    current.append(g); current_bytes+=size
                if current: chunks.append(current)
                if not chunks: chunks=[[]]
                # Byte packing is only a cheap first partition. The exact Decider
                # planner checks every completed request, recursively splitting
                # whole source groups where necessary and holding oversized atoms.
                held=[]
                while True:
                    changed=False; checked=[]; total=len(chunks)
                    for chunk_no,ch in enumerate(chunks,1):
                        state={"reference_text":c["reference_text"],"reader_context":section_context(s["hierarchy"],ch,chunk_no,total,len(body),prior_context(groups,h)),"target_kind":c["target_kind"],"target_text":h["text"]}
                        if count(state,{"type":"choice","instructions":c["question"],"criteria":c["options"]}) is None:
                            if len(ch)>1:
                                mid=len(ch)//2; checked.extend([ch[:mid],ch[mid:]]); changed=True
                            elif ch:
                                held.append(ch[0])
                            else:
                                checked.append(ch)
                        else: checked.append(ch)
                    chunks=checked
                    if not changed: break
                if held:
                    for g in held:
                        report["unassessable"].append({"document":doc["id"],"criterion":cid,"group_ordinal":g["group_ordinal"],"scope":"section_evidence","reason":"whole raw group cannot fit with complete request framing"})
                    chunks=[ch for ch in chunks if ch]
                    if not chunks: chunks=[[]]
                for ci,ch in enumerate(chunks,1):
                    state={"reference_text":c["reference_text"],"reader_context":section_context(s["hierarchy"],ch,ci,len(chunks),len(body),prior_context(groups,h)),"target_kind":c["target_kind"],"target_text":h["text"]}
                    case(cases,doc,cid,c,state,[h],ch,count,ci,len(chunks))
                section_row["chunk_count"]=max(section_row["chunk_count"],len(chunks)); dr["eligible"][cid]=dr["eligible"].get(cid,0)+1
                held_for_scope=sum(1 for item in report["unassessable"] if item.get("document")==doc["id"] and item.get("criterion")==cid
                                   and item.get("group_ordinal") in {x["group_ordinal"] for x in body})
                section_row.setdefault("whole_scope_status_by_criterion",{})[cid]={"status":scope_status(len(chunks),held_for_scope),
                    "chunk_count":len(chunks),"all_chunks_required":len(chunks)>1,"unassessable_group_count":held_for_scope}
            for cid in doc["criterion_ids_by_target_kind"].get("heading",[]):
                section_row.setdefault("aggregate_request_ids_by_criterion",{})[cid]=[
                    x["request"]["id"] for x in cases if x["criterion_id"]==cid and x["request"]["id"].startswith(f"{doc['id']}:{cid}:g{h['group_ordinal']:04d}:")]
            dr["sections"].append(section_row)
        for g in groups:
            k=g["token_kind"]
            if k=="heading": continue
            ids=doc["criterion_ids_by_target_kind"].get(k,[])
            if not ids:
                dr["unsupported_kind_counts"][k]=dr["unsupported_kind_counts"].get(k,0)+1
                report["unsupported"].append(unsupported_group_record(doc["id"],g,"no configured criterion for this raw group kind"))
            for cid in ids:
                c=criteria[cid]; state={"reference_text":c["reference_text"],"reader_context":prior_context(groups,g),"target_kind":c["target_kind"],"target_text":g["text"]}
                if count(state,{"type":"choice","instructions":c["question"],"criteria":c["options"]}) is None: report["unassessable"].append({"document":doc["id"],"criterion":cid,"group_ordinal":g["group_ordinal"],"reason":"whole raw group cannot fit with complete request framing"})
                else: case(cases,doc,cid,c,state,[g],[],count)
                dr["eligible"][cid]=dr["eligible"].get(cid,0)+1
        covered={g["group_ordinal"] for s in sec for g in s["body"]}
        for g in groups:
            if g["token_kind"]!="heading" and g["group_ordinal"] not in covered:
                dr["unsupported_kind_counts"][g["token_kind"]]=dr["unsupported_kind_counts"].get(g["token_kind"],0)+1
                if not any(x["document"]==doc["id"] and x["group_ordinal"]==g["group_ordinal"] for x in report["unsupported"]):
                    report["unsupported"].append(unsupported_group_record(doc["id"],g,"raw group occurs before the first addressed heading"))
        report["documents"].append(dr)
    if not cases: raise Refused("no complete assessable requests were produced")
    batches=[]
    for bi,start in enumerate(range(0,len(cases),MAX_BATCH),1):
        batch=cases[start:start+MAX_BATCH]
        payload={"schema":"local-classifier-diagnostic-v1","model_path":data["model_path"],"adapter_path":None,"base_revision":data["base_revision"],"model_name":data["model_name"],"requests":[x["request"] for x in batch]}
        name=f"REQUESTS-{bi:03d}.json"; write_private(out/name,payload)
        batches.append({"path":name,"count":len(batch),"request_ids":[x["request"]["id"] for x in batch]})
    report["request_count"]=len(cases); report["batch_count"]=len(batches); report["batches"]=batches
    report["criteria_request_counts"]={}; report["request_coverage"]=[]
    for x in cases:
        report["criteria_request_counts"][x["criterion_id"]]=report["criteria_request_counts"].get(x["criterion_id"],0)+1
        report["request_coverage"].append({"request_id":x["request"]["id"],"criterion_id":x["criterion_id"],"token_count":x["token_count"],"chunk_no":x["chunk_no"],"chunk_total":x["chunk_total"],"source_groups":x["source_groups"]})
    apply_scope_audit(report,data)
    report["composition_data_identity"]="blake3:"+b3(data_raw)
    report["exact_tokenizer_plan"]={"runtime_source":runtime,"tokenizer_identity":tokenizer,"max_tokens":MAX_TOKENS,"inference_performed":False,"model_weights_loaded":False}
    write_private(out/"COMPOSITION-REPORT.json",report)
    print(json.dumps({"state":"composed","request_count":len(cases),"batch_count":len(batches),"unassessable":len(report["unassessable"]),"inference_performed":False,"model_weights_loaded":False}))

if __name__ == "__main__":
    try: main()
    except Exception as e:
        print(json.dumps({"state":"refused","error":str(e)}),file=sys.stderr); raise
