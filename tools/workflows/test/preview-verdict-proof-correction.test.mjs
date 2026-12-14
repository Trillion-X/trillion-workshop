import test from 'node:test';
import assert from 'node:assert/strict';
import { correction, correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';

const rule=correction('checks-verdicts-bind-complete-preview-before-and-after');
const part=rule.steps[0];
// Exact reviewed live writer shape, without duplicating the SQL or parameter values in the correction.
const original={id:'checks#verdicts',kind:'ask',config:{context:{do:"Write each required piece check's result for the exact cut as a piece_check_verdicts row (no AI turn), so piece_gate reads a verdict per required check.",step_id:'checks#verdicts',title:"Record each required check's verdict on the exact cut"},name:'tool:run-sql-in-my-database',input:{database:{$kind:'binding',resolve_nested_bindings:true,select:{from:'literal',value:0},transform:[{args:{values:[{$kind:'binding',select:{from:'input',path:'database'}},{$kind:'binding',select:{from:'input',path:'store.credential_name'},transform:[{args:{pattern:'-connection$',replacement:''},op:'op:core.text_regex_replace'}]}]},op:'op:core.coalesce'}]}}}};
for(const c of part.changes)original.config.input[c.path.at(-1)]=structuredClone(c.value_before);
const fixture=()=>({steps:[{id:'checks#gather',kind:'ask',config:{name:'python3'}},{id:'checks#copy-consistency',kind:'ask',config:{name:'python3'}},structuredClone(original),{id:'checks#failed',kind:'return'}],edges:[{from:'checks#copy-consistency',to:'checks#verdicts',kind:'on_result'},{from:'checks#verdicts',to:'checks#failed',kind:'always'}]});
test('guard matches reviewed writer and only changes its SQL, params and named edges',()=>{
 const before=fixture(),saved=structuredClone(before);
 assert.equal(hash(original),part.original_step_sha256);
 const fixed=correctedDefinition(before,rule);
 assert.equal(fixed.changed,true);
 assert.deepEqual(before,saved);
 const expected=structuredClone(before);
 for(const c of part.changes)expected.steps[2].config.input[c.path.at(-1)]=c.value_after;
 const edges=rule.steps[1].edges_changed;
 expected.edges[1]=structuredClone(edges[0].after);
 expected.edges.push(structuredClone(edges[1].after));
 assert.deepEqual(fixed.definition,expected);
 assert.equal(hash(fixed.definition.steps[2]),part.corrected_step_sha256);
});
test('reapplying does not change the fixed recipe',()=>{
 const first=correctedDefinition(fixture(),rule);
 const second=correctedDefinition(first.definition,rule);
 assert.equal(second.changed,false);
 assert.deepEqual(second.definition,first.definition);
});
test('refuses an altered live writer and leaves it untouched',()=>{
 const before=fixture();
 before.steps[2].config.context.title+=' changed';
 const saved=structuredClone(before);
 assert.throws(()=>correctedDefinition(before,rule),/step_changed/);
 assert.deepEqual(before,saved);
});
test('refuses a duplicate writer',()=>{
 const before=fixture();before.steps.push(structuredClone(original));
 assert.throws(()=>correctedDefinition(before,rule),/step_missing_or_duplicated/);
});
test('initial writer refuses incomplete persistence and uses existing quality path only for complete results',()=>{
 const before=fixture();
 const {definition}=correctedDefinition(before,rule);
 const edges=definition.edges.filter(e=>e.from==='checks#verdicts');
 assert.equal(edges.length,2);
 assert.ok(edges.every(e=>e.kind==='on_result'));
 const good=edges.find(e=>e.to==='checks#failed');
 const bad=edges.find(e=>e.to==='checks#verdicts-unkept');
 assert.deepEqual(good.config.select,{from:'input',path:'output.rows.0.verdicts_complete'});
 assert.deepEqual(good.config.transform,[{args:{value:true},op:'op:core.equals'}]);
 assert.deepEqual(bad.config.transform,[...good.config.transform,{op:'op:core.not'}]);
 const sql=definition.steps[2].config.input.sql;
 assert.ok(sql.includes('((SELECT count(*) FROM k)=1 AND (SELECT count(*) FROM ins)>0 AND NOT EXISTS'));
 assert.ok(sql.endsWith('AS verdicts_complete'));
});
test('initial writer derives required checks only from a single declared artifact before writes',()=>{
 const sql=correctedDefinition(fixture(),rule).definition.steps[2].config.input.sql;
 assert.ok(sql.includes("x->>'file_identity' fid"));
 assert.ok(sql.includes("scope AS (SELECT k.* FROM k,m WHERE (SELECT count(*) FROM k)=1 AND jsonb_array_length(m.made)=1"));
 assert.ok(sql.includes("nullif(btrim(k.piece),'') IS NOT NULL"));
 assert.ok(sql.includes("SELECT coalesce(k.version,k.fid) fid"));
 assert.ok(sql.includes("FROM scope k JOIN public.piece_required_checks"));
 assert.ok(!sql.includes("FROM cuts CROSS JOIN k"));
 assert.ok(!sql.includes("cuts AS (SELECT DISTINCT x->>'cut'"));
});
test('version preview verdicts require the version to belong to the declared piece timeline',()=>{
 const sql=correctedDefinition(fixture(),rule).definition.steps[2].config.input.sql;
 const scope=sql.split('scope AS (')[1].split(',\nreq AS')[0];
 assert.ok(scope.includes("k.version IS NULL OR EXISTS (SELECT 1 FROM public.things t JOIN public.versions v ON v.thing=t.facts->>'timeline' AND v.id=k.version WHERE t.id=k.piece AND t.kind='piece')"));
 assert.ok(!scope.includes('v.id=t.head'), 'historical versions remain eligible');
});
test('initial writer edge drift is refused rather than overwritten',()=>{
 const before=fixture();
 before.edges[1].kind='on_result';
 const saved=structuredClone(before);
 assert.throws(()=>correctedDefinition(before,rule),/edge_changed/);
 assert.deepEqual(before,saved);
});
test('proof arguments bind the two actual preceding step outputs, not caller input',()=>{
 const {definition}=correctedDefinition(fixture(),rule);
 const input=definition.steps[2].config.input;
 assert.equal(input.params.length,9);
 for(const [i,key,path] of [[6,'checks#gather','output.cut_source'],[7,'checks#copy-consistency','output'],[8,'checks#gather','output.effective_requirements']]){
  const binding=input.params[i];
  assert.deepEqual(binding.transform[0].args.values[0].select,{from:'steps',key,path});
  assert.equal(binding.transform[1].op,'op:core.stringify');
 }
 assert.ok(input.sql.includes("'checked_source', $7::jsonb, 'copy_consistency', $8::jsonb"));
 assert.ok(input.sql.includes("$8::jsonb->'before'=$7::jsonb"));
 assert.ok(!input.sql.includes("OR req.fid IN (SELECT version FROM k WHERE version IS NOT NULL)"));
});

/* The two exact reviewed live steps (definition 5d0eb4bc7d32acba357cf7f37b753cfd).
 * This is an immutable regression fixture, never an installed recipe. Execute the real route
 * program after the normal guarded correction, with only the database budget lookup replaced
 * by a fixed test budget. No live database writes or account lookups from this test. */
import {spawnSync} from 'node:child_process';
const recutRule=correction('checks-reverdicts-bind-current-kept-recut');
const recutFixture={
  "steps": [
    {
      "config": {
        "context": {
          "step_id": "fix#route",
          "title": "After one fix pass: done, again (the failing set shrank and the budget allows), ask (a choice only a person holds) or waiting_on_tool (its owner named); no AI turn."
        },
        "input": {
          "argv": [
            "-I",
            "-c",
            "\"\"\"fix#route of workflow:make-one-piece-checks:fix-once, run directly on this computer: after one fix pass, what the run does next,\ndecided from the checks alone (no AI turn). stdin = {round, before (failed check ids this pass started with), before_results,\nresults and ready (checks#recheck), measure (checks#remeasure checks), lips (checks#relip-sync answer), clips (checks#reclip-quality answer), cannot_fix (edit#fix's, when it re-cut\nnothing), store (the run's store)}. On ask it also names subject, scope, device and purpose for answer-a-question. The fix budget is the agency's settings row record:setting:make-one-piece-checks~fix-rounds (max_rounds).\n\nEach failing check still failing is one of:\n  owner        cannot_fix names {check, owner: {kind: finding|lane, id}}: a tool gap; the run waits on that owner, never on the person\n  ask          cannot_fix names {check, choice_between: [rule row, rule row]} (a choice between the person's own rules),\n               {check, consent_of: {subject}} (a right only another person can give) or {check, needs_footage: what} (filming)\n  unclassified anything else\ndecision: done (nothing fails) | again (something still fails, the set shrank, rounds < max_rounds, and the fix re-cut) |\n          ask (some failure is a choice only the person or another person holds) | waiting_on_tool (the rest: named owners first;\n          unclassified failures wait on \"anyone\" to name their owner). Prints the decision with every list; always exits 0.\"\"\"\nimport json\nimport sys\n\nLIB = '/Users/brianakhtar/dev/ai-command-center/.claude/hooks/lib'\nROW = 'record:setting:make-one-piece-checks~fix-rounds'\n\ngiven = json.load(sys.stdin)\n\n\ndef budget():\n    \"\"\"max_rounds from the agency's settings row (held road); 1 when it cannot be read, with why\"\"\"\n    try:\n        sys.path.insert(0, LIB)\n        import agency_database\n        import agency_database; sql_here = agency_database.sql_here()\n        conn = sql_here.connect(agency_database.connection())\n        try:\n            with conn.cursor() as cur:\n                cur.execute(\"SELECT settings->>'max_rounds' FROM public.settings WHERE id = %s AND status = 'active'\", [ROW])\n                got = cur.fetchone()\n        finally:\n            conn.close()\n        return (int(got[0]), None) if got and got[0] else (1, f'{ROW} holds no max_rounds')\n    except Exception as error:\n        return 1, f'could not read {ROW}: {str(error)[:200]}'\n\n\ndef failing(results, measure, lips, clips=None):\n    out = [r for r in results or [] if isinstance(r, dict) and r.get('status') == 'failed']\n    seen = {r.get('check') for r in out}\n    for c in measure or []:\n        if isinstance(c, dict) and c.get('passed') is False and c.get('id') not in seen:\n            out.append({'check': c.get('id'), 'status': 'failed', 'evidence': f\"{c.get('value')} against {c.get('limit')}\"})\n    if isinstance(lips, dict) and lips.get('verdict') == 'fail' and 'voice-and-mouth-in-sync' not in seen:\n        out.append({'check': 'voice-and-mouth-in-sync', 'status': 'failed', 'evidence': 'lip sync failed: ' + json.dumps(lips.get('failed'))})\n    if isinstance(clips, dict) and clips.get('verdict') == 'fail' and 'no-upscaled-low-quality-sources' not in seen:\n        out.append({'check': 'no-upscaled-low-quality-sources', 'status': 'failed',\n                    'evidence': '; '.join(f\"clip {c.get('clip')}: {', '.join(c.get('reasons') or [])}\" for c in clips.get('failed') or [])[:600] or 'clip quality failed'})\n    return out\n\n\nrounds = int(given.get('round') or 0) + 1\nmax_rounds, budget_why = budget()\nbefore = set(given.get('before') or [])\ncannot = given.get('cannot_fix')\ncannot = cannot if isinstance(cannot, list) else []\nrecut = not cannot\nnow = failing(given.get('results'), given.get('measure'), given.get('lips'), given.get('clips')) if recut else list(given.get('before_results') or [])\nids = sorted({str(r.get('check')) for r in now})\nnamed = {str(c.get('check')): c for c in cannot if isinstance(c, dict) and c.get('check')}\nowners, asks, unclassified = [], [], []\nfor i in ids:\n    c = named.get(i)\n    if c and isinstance(c.get('owner'), dict) and c['owner'].get('kind') in ('finding', 'lane') and c['owner'].get('id'):\n        owners.append({'check': i, 'owner': f\"{c['owner']['kind']}:{c['owner']['id']}\".replace('finding:finding:', 'finding:'),\n                       'why': c.get('why')})\n    elif c and (c.get('choice_between') or c.get('consent_of') or c.get('needs_footage')):\n        asks.append({'check': i, **{k: c[k] for k in ('choice_between', 'consent_of', 'needs_footage', 'why') if c.get(k)}})\n    else:\n        unclassified.append(i)\nshrank = bool(before) and set(ids) < before\nif not ids:\n    decision = 'done'\nelif recut and shrank and rounds < max_rounds:\n    decision = 'again'\nelif asks:\n    decision = 'ask'\nelse:\n    decision = 'waiting_on_tool'\nwaiting_on = owners[0]['owner'] if owners else 'anyone'\n\n\ndef store_account():\n    \"\"\"the account whose pursuit store this run writes (account_stores.fills.store.credential_name); None with why when unread\"\"\"\n    cred = (given.get('store') or {}).get('credential_name') if isinstance(given.get('store'), dict) else None\n    if not cred:\n        return None, 'the run names no store credential'\n    try:\n        sys.path.insert(0, LIB)\n        import agency_database\n        import agency_database; sql_here = agency_database.sql_here()\n        agency = sql_here.connect(agency_database.connection())\n        try:\n            with agency.cursor() as cur:\n                cur.execute(\"SELECT s->>'database' FROM public.where_each_kind_lives w, jsonb_array_elements(w.sources) s WHERE w.pursuit = 'trillion_x_pursuits' AND w.kind = 'accounts' AND s->>'table' = 'account_stores' LIMIT 1\")\n                where = cur.fetchone()\n        finally:\n            agency.close()\n        if not where:\n            return None, 'the map names no source for the kind accounts'\n        conn = sql_here.connect(where[0] + '-connection')\n        try:\n            with conn.cursor() as cur:\n                cur.execute(\"SELECT DISTINCT account FROM public.account_stores WHERE fills->'store'->>'credential_name' = %s\", [cred])\n                got = [r[0] for r in cur.fetchall()]\n        finally:\n            conn.close()\n        return (got[0], None) if len(got) == 1 else (None, f'{len(got)} accounts hold {cred}')\n    except Exception as error:\n        return None, f'could not read account_stores: {str(error)[:200]}'\n\n\n# Who the question is about, and which approval scope decides it (approval_setting scope rows): another person's right is that person's;\n# a choice between rules or filming belongs to the account that holds this run's store (person_aliases maps it to a person).\nask_about = {}\nif decision == 'ask':\n    consent = next((a['consent_of'] for a in asks if a.get('consent_of')), None)\n    if consent:\n        who = consent.get('subject') if isinstance(consent, dict) else consent\n        ask_about = {'subject': str(who) if who else None, 'scope': None, 'device': False}\n    else:\n        account, account_why = store_account()\n        ask_about = {'subject': account, 'device': any(a.get('needs_footage') for a in asks),\n                     'scope': 'choice-between-his-rules' if any(a.get('choice_between') for a in asks) else 'device-in-hand',\n                     **({'subject_why': account_why} if account_why else {})}\n    ask_about['purpose'] = 'fix a failing check: ' + ', '.join(a['check'] for a in asks)\nprint(json.dumps({'round': rounds, 'max_rounds': max_rounds, **({'budget_why': budget_why} if budget_why else {}), 'decision': decision,\n                  'continue': decision == 'again', 'held': not ids, 'shrank': shrank, 'before': sorted(before), 'failed_ids': ids,\n                  'failed_results': now, 'results': given.get('results') or [], 'ready': [c for c in given.get('ready') or [] if not ids], 'owners': owners, 'asks': asks,\n                  'unclassified': unclassified, 'waiting_on': waiting_on, **ask_about}))\n"
          ],
          "do": "After one fix pass: done, again (the failing set shrank and the budget allows), ask (a choice only a person holds) or waiting_on_tool (its owner named); no AI turn.",
          "stdin": {
            "$kind": "binding",
            "resolve_nested_bindings": true,
            "select": {
              "from": "literal",
              "value": 0
            },
            "transform": [
              {
                "args": {
                  "values": [
                    {
                      "before": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "fix#failures",
                          "path": "output.failed_ids"
                        }
                      },
                      "before_results": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "fix#failures",
                          "path": "output.failed"
                        }
                      },
                      "cannot_fix": {
                        "$kind": "binding",
                        "omit_if_missing": true,
                        "select": {
                          "from": "steps",
                          "key": "edit#fix",
                          "path": "output.cannot_fix"
                        }
                      },
                      "clips": {
                        "$kind": "binding",
                        "omit_if_missing": true,
                        "select": {
                          "from": "steps",
                          "key": "checks#reclip-quality",
                          "path": "output"
                        }
                      },
                      "lips": {
                        "$kind": "binding",
                        "omit_if_missing": true,
                        "select": {
                          "from": "steps",
                          "key": "checks#relip-sync",
                          "path": "output"
                        }
                      },
                      "measure": {
                        "$kind": "binding",
                        "omit_if_missing": true,
                        "select": {
                          "from": "steps",
                          "key": "checks#remeasure",
                          "path": "output.checks"
                        }
                      },
                      "ready": {
                        "$kind": "binding",
                        "omit_if_missing": true,
                        "select": {
                          "from": "steps",
                          "key": "checks#recheck",
                          "path": "output.ready"
                        }
                      },
                      "results": {
                        "$kind": "binding",
                        "omit_if_missing": true,
                        "select": {
                          "from": "steps",
                          "key": "checks#recheck",
                          "path": "output.results"
                        }
                      },
                      "round": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "fix#failures",
                          "path": "output.round"
                        }
                      },
                      "store": {
                        "$kind": "binding",
                        "omit_if_missing": true,
                        "select": {
                          "from": "input",
                          "path": "store"
                        }
                      }
                    }
                  ]
                },
                "op": "op:core.coalesce"
              }
            ]
          },
          "submit": {
            "properties": {
              "decision": {
                "enum": [
                  "done",
                  "again",
                  "ask",
                  "waiting_on_tool"
                ]
              }
            },
            "required": [
              "decision",
              "continue",
              "round",
              "failed_ids"
            ],
            "type": "object"
          }
        },
        "name": "python3"
      },
      "id": "fix#route",
      "kind": "ask"
    },
    {
      "config": {
        "context": {
          "do": "Write each required piece check's result for the exact cut as a piece_check_verdicts row (no AI turn), so piece_gate reads a verdict per required check.",
          "step_id": "checks#reverdicts",
          "title": "Record each required check's verdict on the exact cut"
        },
        "input": {
          "database": {
            "$kind": "binding",
            "resolve_nested_bindings": true,
            "select": {
              "from": "literal",
              "value": 0
            },
            "transform": [
              {
                "args": {
                  "values": [
                    {
                      "$kind": "binding",
                      "select": {
                        "from": "input",
                        "path": "database"
                      }
                    },
                    {
                      "$kind": "binding",
                      "select": {
                        "from": "input",
                        "path": "store.credential_name"
                      },
                      "transform": [
                        {
                          "args": {
                            "pattern": "-connection$",
                            "replacement": ""
                          },
                          "op": "op:core.text_regex_replace"
                        }
                      ]
                    }
                  ]
                },
                "op": "op:core.coalesce"
              }
            ]
          },
          "params": [
            {
              "$kind": "binding",
              "select": {
                "from": "steps",
                "key": "checks#recheck",
                "path": "output"
              },
              "transform": [
                {
                  "args": {
                    "format": "json"
                  },
                  "op": "op:core.stringify"
                }
              ]
            },
            {
              "$kind": "binding",
              "select": {
                "from": "steps",
                "key": "edit#answer",
                "path": "output.made"
              },
              "transform": [
                {
                  "args": {
                    "format": "json"
                  },
                  "op": "op:core.stringify"
                }
              ]
            },
            {
              "$kind": "binding",
              "select": {
                "from": "start",
                "path": "start_id"
              }
            },
            "checks#recheck"
          ],
          "sql": "WITH p AS (SELECT $1::jsonb res, $2::jsonb made, $3::text run, $4::text step),\nk AS (SELECT DISTINCT x->>'kind' kind, x->>'piece' piece FROM p, jsonb_array_elements(CASE WHEN jsonb_typeof(p.made)='array' THEN p.made ELSE '[]'::jsonb END) x WHERE coalesce(x->>'kind','')<>''),\nr AS (SELECT x FROM p, jsonb_array_elements(CASE WHEN jsonb_typeof(p.res->'results')='array' THEN p.res->'results' ELSE '[]'::jsonb END) x WHERE x->>'cut' ~ '^1f:[0-9a-f]{64}$'),\ncuts AS (SELECT DISTINCT x->>'cut' fid FROM r),\nreq AS (SELECT cuts.fid, k.kind, k.piece, q.check_id, q.threshold->'bar'->>'superseded_by' via FROM cuts CROSS JOIN k JOIN public.piece_required_checks q ON q.kind=k.kind AND q.required AND (q.since IS NULL OR q.since<=now())),\npick AS (SELECT DISTINCT ON (req.fid, req.check_id) req.fid, req.kind, req.piece, req.check_id, r.x FROM req JOIN r ON r.x->>'cut'=req.fid AND r.x->>'check' IN (req.check_id, coalesce(req.via, req.check_id)) ORDER BY req.fid, req.check_id, (r.x->>'check'=req.check_id) DESC),\nins AS (INSERT INTO public.piece_check_verdicts (file_identity, check_id, passed, reviewer, maker, reason, evidence, run, piece)\n  SELECT pick.fid, pick.check_id, pick.x->>'status'='passed', nullif(btrim(pick.x->>'by'),''), 'run:'||p.run||'#edit',\n         left(coalesce(pick.x->>'status','')||': '||coalesce(pick.x->>'evidence',''),1000),\n         jsonb_build_object('result', pick.x, 'step', p.step, 'given_by_check', pick.x->>'check'), p.run, pick.piece\n  FROM pick, p RETURNING file_identity, check_id, passed, reviewer)\nSELECT (SELECT count(*) FROM ins)::int AS written,\n  coalesce((SELECT jsonb_agg(jsonb_build_object('cut',file_identity,'check',check_id,'passed',passed,'reviewer',reviewer)) FROM ins),'[]'::jsonb) AS verdicts,\n  coalesce((SELECT jsonb_agg(jsonb_build_object('cut',req.fid,'check',req.check_id)) FROM req WHERE NOT EXISTS (SELECT 1 FROM pick WHERE pick.fid=req.fid AND pick.check_id=req.check_id)),'[]'::jsonb) AS no_result,\n  (SELECT count(*) FROM k)::int AS kinds"
        },
        "name": "tool:run-sql-in-my-database"
      },
      "id": "checks#reverdicts",
      "kind": "ask"
    }
  ],
  "edges": []
};
recutFixture.steps.push({"config":{"context":{"step_id":"checks#regather"},"files_read":{"cap_bytes":170000000,"prefix":"checks"},"input":{"argv":["-I","-c","\"\"\"checks#gather of workflow:make-one-piece-checks, run directly on this computer (stdin = {cut, run, aspect, timeline?, spec?,\nbeats, database}). It decides whether the cut is measured and builds the request of tool:measure-a-cut-against-its-limits,\nwhich checks#measure runs by id; it measures nothing itself.\n- A cut is measured only when its kept thing names this run's edit step (facts.made_by_run); else measure false, not_run\n  made-by-this-run 'not made by this run'.\n- The checks, word timer and spoken forms come from the owner's format row record:setting:measure-a-cut-against-its-limits~format~\n  <pursuit>-short-form (a vertical cut) or -long-form (any other), in the owner's database; each rows_from entry is one SQL read\n  into rows (its `as` path when given), so every limit keeps its one home.\n- A check that needs what the edit did not hand in (breath_s a timeline, overlay_seconds and inside_zone a spec) goes to not_run\n  with why, never measured on nothing.\n- cut_words is the edit's words.json (stdin words: the cutter's own kept words with their times), so the word and caption checks hold the cut to what the edit says; without it they fall back to the word timer hearing the cut.\n- The script is the timeline's texts when the edit handed a timeline, else every spoken beat of the script step.\n- motion is the piece's visual-format row by aspect, format_references format:<pursuit>-short-form or -long-form (its\n  motion_reference and its motion_bar row with that row's settings), never a series or device row; when it is missing,\n  not_run names motion and the missing row.\n- lip_sync is the request of tool:measure-lip-sync-of-a-piece (checks#lip-sync runs it by id): the edit's edit.json, the cut as a\n  Files identity, the rule from the owner's piece_required_checks row voice-and-mouth-in-sync (threshold.bar) and a stream read\n  budget; lip_sync_ready is false, and not_run names lip-sync, when the edit handed no edit.json or the row is missing.\n- clip_quality is the request of tool:check-clip-scale-and-bitrate (checks#clip-quality runs it by id): the cutter's geometry.json and the\n  owner's no-upscaled-low-quality-sources rule; clip_quality_ready is false, and not_run names clip-quality, without them.\nPrints {measure, made_by_this_run, cut, request?, not_run, rows, format_row, motion, lip_sync?, lip_sync_ready, clip_quality?,\nclip_quality_ready}; always exits 0.\"\"\"\nimport json, os, re, subprocess, sys\n\n\nLIB_DIR = '/Users/brianakhtar/dev/ai-command-center/.claude/hooks/lib'\n\n\ndef held_statements(database, statements):\n    \"\"\"each statement run on the held connection of DATABASE (a database name or a held connection name), answered as the engine's SQL\n    tool answered it: {rows} or {error}; code on this computer reads Postgres directly, never through tools:run\"\"\"\n    import json as _json\n    if LIB_DIR not in sys.path:\n        sys.path.insert(0, LIB_DIR)\n    import agency_database; sql_here = agency_database.sql_here()\n    conn = sql_here.connect(database if str(database).endswith('-connection') else f'{database}-connection')\n    out = []\n    try:\n        for st in statements:\n            try:\n                found = list(sql_here.rows(conn, st['sql'], st.get('params')))\n                out.append({'rows': _json.loads(_json.dumps(found, default=str))})\n            except Exception as error:\n                conn.rollback()\n                out.append({'error': str(error)[:300]})\n    finally:\n        conn.close()\n    return out\n\n\ngiven = json.load(sys.stdin)\ndb = given.get('database')\npiece_picture = given.get('piece_picture_format')\n\ndef report_json(answer):\n    route = 'after-lips'\n    if answer.get('made_by_this_run') is False:\n        # no kept thing names this run's edit step: refuse in those words (no-kept-cut), never fall through to a missing binding\n        route = 'no-kept-cut'\n        answer = dict(answer, no_kept_cut_error='no kept cut for ' + str(answer.get('cut')) + ': '\n                      + '; '.join(str(item.get('why')) for item in answer.get('not_run') or [] if isinstance(item, dict)))\n    elif answer.get('piece_format_refused'):\n        route = 'piece-format-refused'\n    elif answer.get('lip_sync_ready') is True:\n        route = 'lip-sync'\n    return json.dumps(dict(answer, gather_route=route))\n\n\nLIB = '/Users/brianakhtar/dev/ai-command-center/.claude/hooks/lib'\n\ndef agency_rows(sql, params):\n    \"\"\"The agency's own database is read on this computer's held road (lib/agency_database.py names it from DATA\n    hook-database-road.json), the road its rows are written by; the engine's SQL tool is refused its things table.\"\"\"\n    sys.path.insert(0, LIB)\n    import agency_database; sql_here = agency_database.sql_here()\n    import re as _re\n    conn = sql_here.connect(agency_database.connection())\n    try:\n        cur = conn.cursor()\n        cur.execute(_re.sub(r'\\$(\\d+)', '%s', sql), params or [])\n        names = [c[0] for c in cur.description]\n        return [dict(zip(names, row)) for row in cur.fetchall()]\n    finally:\n        conn.close()\n\ndef agency_database_name():\n    sys.path.insert(0, LIB)\n    import agency_database\n    return agency_database.database()\n\ndef call(database, sql, params=None):\n    if database == agency_database_name():\n        return agency_rows(sql, params)\n    return engine_call(database, sql, params)\n\ndef engine_call(database, sql, params=None):\n    res = held_statements(database, [{'sql': sql, 'params': params}])[0]\n    if res.get('error'):\n        raise RuntimeError(f\"{database}: {str(res['error'])[:200]}\")\n    return res['rows'] or []\n\n# A cut is measured only when the run that hands it in made it: its kept thing (kind cut or render, by identity, in the\n# owner's database or the agency's) names this run's edit step in facts.made_by_run. A borrowed or replayed cut is not-run.\ndef made_by_this_run(cut, run):\n    if not str(cut).startswith(('1f:', '12:')):\n        return False, 'the cut is not a Files identity'\n    short = '-'.join(str(run or '').split('-')[:2])\n    if not short:\n        return False, 'the run has no name to compare (start_id)'\n    seen = []\n    for database in dict.fromkeys([db, 'trillion_x_pursuits_for_who_runs_it']):\n        for row in call(database, \"SELECT id, facts->'made_by_run' AS m FROM public.things WHERE identity = $1 AND kind IN ('cut', 'render')\", [cut]):\n            m = row.get('m')\n            text = json.dumps(m) if not isinstance(m, str) else m\n            seen.append(f\"{database}.{row['id']}: {text[:160] if m else 'no made_by_run'}\")\n            step = (m.get('step') if isinstance(m, dict) else text) or ''\n            ran = (m.get('run') if isinstance(m, dict) else text) or ''\n            if short in str(ran) and 'edit' in str(step):\n                return True, f\"{database}.{row['id']} names this run's edit step\"\n    return False, ('not made by this run: ' + '; '.join(seen)) if seen else 'not made by this run: no kept thing of kind cut or render holds this identity'\ntry:\n    ok, why_made = made_by_this_run(given['cut'], given.get('run'))\nexcept Exception as error:\n    print(report_json({'measure': False, 'made_by_this_run': False, 'cut': given['cut'],\n                      'not_run': [{'id': 'made-by-this-run', 'why': f'could not read who made the cut: {error}'}]}))\n    sys.exit(0)\nif not ok:\n    print(report_json({'measure': False, 'made_by_this_run': False, 'cut': given['cut'],\n                      'not_run': [{'id': 'made-by-this-run', 'why': why_made}]}))\n    sys.exit(0)\n\n\n# The lip sync of every converted-voice span, measured by tool:measure-lip-sync-of-a-piece on the rendered cut (its own stream, with a\n# read budget), judged by the owner's voice-and-mouth-in-sync row.\nlip_sync, lip_why = None, None\nif not given.get('edit'):\n    lip_why = 'the edit handed no edit.json, so its converted-voice spans are not known'\nelse:\n    try:\n        bar = call(db, \"SELECT threshold->'bar' AS b FROM public.piece_required_checks WHERE check_id = 'voice-and-mouth-in-sync' AND required ORDER BY since DESC NULLS LAST LIMIT 1\")\n        rule = (bar[0]['b'] if bar else None)\n        rule = json.loads(rule) if isinstance(rule, str) else rule\n        if not rule:\n            lip_why = f'{db} piece_required_checks holds no required voice-and-mouth-in-sync row with a threshold.bar'\n        else:\n            lip_sync = {'edit': given['edit'], 'piece': {'identity': given['cut']}, 'rule': rule,\n                        'stream': {'read_cap_bytes': 150_000_000, 'caller': 'checks-' + '-'.join(str(given.get('run') or '').split('-')[:2])}}\n            # where the rule applies (Workshop 31980586c4): the folder of kept <clip>.words.json the cutter request names as\n            # clips.words_folder; without it every span is measured as before\n            if given.get('words_folder'):\n                lip_sync['words'] = {'folder': str(given['words_folder'])}\n    except Exception as error:\n        lip_why = f'could not read voice-and-mouth-in-sync in {db}: {str(error)[:200]}'\n# Each clip's picture scale and source bit rate, judged by tool:check-clip-scale-and-bitrate from the cutter's geometry.json (a local file\n# beside the cut: no Files read), by the owner's no-upscaled-low-quality-sources row (max_scale = threshold.max_value,\n# min_source_mbps_1080p = threshold.bar.min_source_mbps_1080p).\nclip_quality, clip_why = None, None\nif not given.get('geometry'):\n    clip_why = 'the edit handed no geometry.json (a cut built before Workshop 8da3ce52b has none)'\nelse:\n    try:\n        got = call(db, \"SELECT threshold AS t FROM public.piece_required_checks WHERE check_id = 'no-upscaled-low-quality-sources' AND kind = 'Video' AND required ORDER BY since DESC NULLS LAST LIMIT 1\")\n        t = got[0]['t'] if got else None\n        t = json.loads(t) if isinstance(t, str) else t\n        scale = float(t['max_value']) if t and t.get('max_value') not in (None, '') else None\n        floor = ((t or {}).get('bar') or {}).get('min_source_mbps_1080p')\n        if scale is None or floor is None:\n            clip_why = f'{db} piece_required_checks no-upscaled-low-quality-sources (Video) gives no max_value and bar.min_source_mbps_1080p'\n        else:\n            clip_quality = {'geometry': given['geometry'], 'rule': {'max_scale': scale, 'min_source_mbps_1080p': float(floor)}}\n    except Exception as error:\n        clip_why = f'could not read no-upscaled-low-quality-sources in {db}: {str(error)[:200]}'\nlip_out = {'lip_sync_ready': lip_sync is not None, **({'lip_sync': lip_sync} if lip_sync else {}),\n           'clip_quality_ready': clip_quality is not None, **({'clip_quality': clip_quality} if clip_quality else {})}\nlip_not_run = ([{'id': 'lip-sync', 'why': lip_why}] if lip_why else []) + ([{'id': 'clip-quality', 'why': clip_why}] if clip_why else [])\n\n# The cut's frame is the truth: its probed width and height (the container header, through the placed Files stream with a small read\n# budget), never the hand-typed aspect. The format is the run's chosen format (format#answer format_reference, e.g.\n# format:ethos-short-form); without one, the probed shape picks short-form (taller than wide) or long-form (any other). A chosen format\n# whose frame the cut does not have is named in not_run and nothing is measured against the wrong limits.\ndef piece_format_errors(profile, stream):\n    \"\"\"Compare observable delivery metadata with the owner-approved picture format.\"\"\"\n    from fractions import Fraction\n\n    frame = profile['frame']\n    encode = profile['encode']\n    errors = []\n    for field in ('width', 'height'):\n        if stream.get(field) != frame[field]:\n            errors.append('%s: expected %s, observed %s' % (field, frame[field], stream.get(field)))\n\n    target_rate = Fraction(*frame['fps'])\n    observed_rate = stream.get('r_frame_rate')\n    try:\n        matches_rate = Fraction(observed_rate) == target_rate\n    except (ValueError, ZeroDivisionError, TypeError):\n        matches_rate = False\n    if not matches_rate:\n        errors.append('Frame rate: expected %s, observed %s' % (target_rate, observed_rate))\n\n    fields = dict(pixel_format='pix_fmt', codec_tag='codec_tag_string', profile='profile',\n                  color_space='color_space', color_transfer='color_transfer', color_primaries='color_primaries')\n    for wanted, measured in fields.items():\n        expected = encode.get(wanted)\n        if expected is None:\n            continue\n        got = stream.get(measured)\n        tidy = lambda value: ''.join(ch for ch in str(value or '').casefold() if ch.isalnum())\n        matches = tidy(expected) == tidy(got) if wanted == 'profile' else expected == got\n        if not matches:\n            errors.append('%s: expected %s, observed %s' % (wanted, expected, got))\n    return errors\n\n\ndef probe(cut):\n    if given.get('probe'):\n        return given['probe']\n    import os as _wf_os; place = _wf_os.environ['WF_WORKSHOP_PLACE'] + '/tools/assemble-a-plan-into-a-cut'\n    sys.path[:0] = [place + '/do-work', place + '/read-data']\n    import streams\n    url = streams.urls_for({'files_stream': {'shell': 'trillion', 'options': {'read_cap_bytes': 20_000_000, 'caller': 'checks-' + '-'.join(str(given.get('run') or '').split('-')[:2])}}}, [cut])[cut]\n    r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate,pix_fmt,profile,codec_tag_string,color_space,color_transfer,color_primaries', '-of', 'json', url],\n                       capture_output=True, text=True, timeout=120)\n    st = (json.loads(r.stdout or '{}').get('streams') or [{}])[0]\n    if not st.get('width') or not st.get('height'):\n        raise RuntimeError(f'ffprobe read no frame size: {r.stderr.strip()[-200:]}')\n    return st\n\n\npursuit = re.sub(r'_for_who_(runs|uses)_it$', '', str(db or ''))\ntry:\n    stream = probe(given['cut'])\n    width, height = int(stream['width']), int(stream['height'])\nexcept Exception as error:\n    reason = 'The cut’s picture metadata could not be read: ' + str(error)[:200]\n    refusal = dict(piece_format_refused=True, piece_format_error=reason) if piece_picture else dict()\n    print(report_json(dict(measure=False, made_by_this_run=True, cut=given['cut'], lip_sync_ready=False,\n                          clip_quality_ready=False, not_run=[dict(id='measure', why=reason)], **refusal)))\n    sys.exit(0)\nif piece_picture:\n    mismatches = piece_format_errors(piece_picture, stream)\n    if mismatches:\n        why = 'The cut does not carry the approved piece format: ' + '; '.join(mismatches)\n        result = dict(measure=False, made_by_this_run=True, cut=given['cut'], piece_format_refused=True, piece_format_error=why,\n                      not_run=[dict(id='approved-piece-format', why=why)])\n        print(report_json(result))\n        sys.exit(0)\nvertical = height > width\nimport re as _re\n\n\ndef resolve_library_id(value, default_database=None):\n    \"\"\"a library id `<database>.<table>:<row id>` (or a bare row id) -> (database, table, row id); the one reading of a library id\"\"\"\n    m = _re.fullmatch(r'(?:([A-Za-z0-9_]+)\\.([A-Za-z0-9_]+):)?(.+)', str(value or ''))\n    if not m:\n        return default_database, None, None\n    return (m.group(1) or default_database), m.group(2), m.group(3)\n\nchosen_db, chosen_table, chosen_id = resolve_library_id(given.get('format_reference'), db)\nif chosen_table not in (None, 'format_references'):\n    print(report_json({'measure': False, 'made_by_this_run': True, 'cut': given['cut'], 'lip_sync_ready': False, 'clip_quality_ready': False,\n                      'not_run': [{'id': 'measure', 'why': f'the chosen format {given.get(\"format_reference\")} is in {chosen_table}, not format_references'}]}))\n    sys.exit(0)\nchosen = chosen_id if chosen_id and chosen_id.startswith('format:') else ''\nshape = 'short' if vertical else 'long'\nsuffix = chosen.split(':', 1)[1] if chosen.startswith('format:') else f'{pursuit}-{shape}-form'\nformat_row = f\"record:setting:measure-a-cut-against-its-limits~format~{suffix}\"\nframe_note = {'width': width, 'height': height, 'aspect_given': given.get('aspect'), 'format': chosen or f'format:{suffix}'}\n\n# The motion check's reference and bar come from the piece's visual-format row (by aspect), never a series or device row.\nvisual = chosen or f\"format:{suffix}\"\nmotion, motion_missing = {'format': visual}, None\ntry:\n    got = call(db, \"SELECT reference->>'motion_reference' AS r, reference->>'motion_bar' AS b, reference->'missing' AS m FROM public.format_references WHERE format_id = $1\", [visual])\n    said = (got[0].get('m') if got else None) or {}\n    motion.update(reference=(got[0]['r'] if got else None), bar_row=(got[0]['b'] if got else None))\n    if not got:\n        motion_missing = f'{db} format_references holds no row {visual}'\n    elif not motion['reference'] or not motion['bar_row']:\n        motion_missing = f'{db} format_references {visual} names no ' + ' and no '.join(\n            k + (f' (the row says: {said[k]})' if isinstance(said, dict) and said.get(k) else '')\n            for k, v in (('motion_reference', motion['reference']), ('motion_bar', motion['bar_row'])) if not v)\n    else:\n        bar = call(db, \"SELECT settings->'value'->'settings' AS s FROM public.coach_settings WHERE id = $1\", [motion['bar_row']])\n        motion['bar'] = (bar[0]['s'] if bar else None)\n        if not motion['bar']:\n            motion_missing = f\"{db} coach_settings holds no {motion['bar_row']}\"\nexcept Exception as error:\n    motion_missing = f'could not read {visual}: {str(error)[:200]}'\nmotion_not_run = [{'id': 'motion', 'why': motion_missing}] if motion_missing else []\nmotion_not_run += lip_not_run\n\ntry:\n    fr = call(db, \"SELECT reference->'frame' AS f FROM public.format_references WHERE format_id = $1\", [visual])\n    f = piece_picture['measurement_frame'] if piece_picture else (fr[0].get('f') if fr else None)\n    f = json.loads(f) if isinstance(f, str) else f\n    shape_of = lambda w, h: 'tall' if h > w else ('wide' if w > h else 'square')\n    if isinstance(f, dict) and f.get('width') and f.get('height') and shape_of(int(f['width']), int(f['height'])) != shape_of(width, height):\n        print(report_json({'measure': False, 'made_by_this_run': True, 'cut': given['cut'], 'frame': frame_note, 'motion': motion, **lip_out,\n                          'not_run': [{'id': 'measure', 'why': f\"the cut is {width}x{height} ({shape_of(width, height)}) but the chosen format {visual} is {f['width']}x{f['height']} ({shape_of(int(f['width']), int(f['height']))}); nothing is measured against another format's limits (a size that differs within the same shape is measured: render-width and render-height name it)\"}] + motion_not_run}))\n        sys.exit(0)\n    found = call(db, \"SELECT settings->'value'->'settings' AS s FROM public.coach_settings WHERE id = $1\", [format_row])\n    settings, why_none = (found[0]['s'] if found else None) or {}, f'{db} coach_settings holds no checks in {format_row}'\nexcept Exception as error:\n    settings, why_none = {}, f'could not read {format_row} in {db}: {str(error)[:200]}'\nif not settings.get('checks'):\n    print(report_json({'measure': False, 'made_by_this_run': True, 'cut': given['cut'], 'format_row': format_row, 'frame': frame_note, 'motion': motion, **lip_out,\n                      'not_run': [{'id': 'measure', 'why': why_none}] + motion_not_run}))\n    sys.exit(0)\n\ndef put(rows, path, value):\n    *parents, last = path.split('.')\n    for p in parents:\n        rows = rows.setdefault(p, {})\n    rows[last] = value\n\n# The person's speech row keeps {spoken: written} (\"gonna\": \"going to\"); the tool counts {written: spoken} as the same word.\nSPEECH = (\"SELECT settings->'value'->'settings'->'spoken_forms' AS f, settings->'value'->'renamed_to' AS rt FROM public.coach_settings WHERE id LIKE \"\n          \"'record:setting:grade-and-repair-speech-audio~person~%' AND settings->'value'->'settings' ? 'spoken_forms' ORDER BY id LIMIT 1\")\n\n\ndef followed(got):\n    \"\"\"the speech row's spoken forms, following renamed_to ({database, table, id}) from a stale copy to the live row\"\"\"\n    row = got[0] if got else {}\n    rt = row.get('rt')\n    rt = json.loads(rt) if isinstance(rt, str) else rt\n    if isinstance(rt, dict) and rt.get('id') and re.fullmatch(r'[a-z_]+', str(rt.get('table') or '')):\n        live = call(rt.get('database') or db, f\"SELECT settings->'spoken_forms' AS f FROM public.{rt['table']} WHERE id = $1\", [rt['id']])\n        if not live or live[0].get('f') is None:\n            raise ValueError(f\"the speech row is renamed to {rt['id']} in {rt.get('database')}.{rt['table']}, which holds no spoken_forms\")\n        return live[0]['f']\n    return row.get('f')\nrows, not_run = {}, list(motion_not_run)\nif piece_picture:\n    rows['format'] = piece_picture['measurement_frame']\n    rows['piece_picture_format'] = piece_picture\n    frame_note['piece_picture_format'] = piece_picture\nfor name, source in (settings.get('rows_from') or {}).items():\n    if piece_picture and (source.get('as') or name) == 'format':\n        continue\n    sql = str(source.get('sql') or '')\n    try:\n        if re.match(r'\\s*(select|with)\\b', sql, re.I):\n            got = call(source.get('database') or db, sql)\n            value = next(iter(got[0].values())) if got else None\n        elif name == 'speech':\n            # The format row names this read in words (no SQL yet): read the person's speech row in the owner's database.\n            forms = followed(call(db, SPEECH))\n            forms = json.loads(forms) if isinstance(forms, str) else forms\n            value = {'spoken_forms': {w2: s2 for s2, w2 in (forms or {}).items()}}\n        else:\n            raise ValueError(f'rows_from.{name} holds no SQL')\n        if value is not None:\n            put(rows, source.get('as') or name, value)\n    except Exception as error:\n        not_run.append({'id': f'rows-from-{name}', 'why': str(error)[:300]})\n\ntimeline, spec = given.get('timeline'), given.get('spec')\nchecks = []\nfor c in settings['checks']:\n    if c['measure'] == 'breath_s' and not timeline:\n        not_run.append({'id': c['id'], 'why': 'the edit handed no timeline, so no join between segments is known'})\n    elif c['measure'] in ('overlay_seconds', 'inside_zone') and not spec:\n        not_run.append({'id': c['id'], 'why': 'the edit handed no overlay spec'})\n    else:\n        checks.append(c)\nscript = None if timeline else [b['words'] for b in given.get('beats') or [] if b.get('source') != 'on-screen' and b.get('words')]\nrequest = {'cut': given['cut'], 'rows': rows, 'checks': checks,\n           **{k: settings[k] for k in ('word_timer', 'spoken_forms') if k in settings},\n           **({'timeline': timeline} if timeline else {}), **({'spec': spec} if spec else {}),\n           **({'script': script} if script else {}),\n           **({'cut_words': given['words']} if given.get('words') else {})}\nprint(report_json({'measure': bool(checks), 'made_by_this_run': True, 'cut': given['cut'], 'request': request,\n                  'not_run': not_run, 'rows': rows, 'format_row': format_row, 'frame': frame_note, 'motion': motion, **lip_out}))\n"],"do":"Decide whether this run's cut is measured (made by this run's edit step) and build the request of tool:measure-a-cut-against-its-limits from the owner's format row; measures nothing itself.","stdin":{"$kind":"binding","resolve_nested_bindings":true,"select":{"from":"literal","value":0},"transform":[{"args":{"values":[{"aspect":{"$kind":"binding","select":{"from":"steps","key":"edit#fix","path":"output.cuts.0.aspect"}},"beats":{"$kind":"binding","select":{"from":"steps","key":"script#answer","path":"output.beats"}},"cut":{"$kind":"binding","select":{"from":"steps","key":"edit#fix","path":"output.cuts.0.file"}},"database":{"$kind":"binding","select":{"from":"steps","key":"read-records#rows","path":"output.database"}},"edit":{"$kind":"binding","omit_if_missing":true,"select":{"from":"steps","key":"edit#fix","path":"output.edit"}},"format_reference":{"$kind":"binding","omit_if_missing":true,"select":{"from":"steps","key":"format#answer","path":"output.format_reference"}},"geometry":{"$kind":"binding","omit_if_missing":true,"select":{"from":"steps","key":"edit#fix","path":"output.geometry"}},"piece_picture_format":{"$kind":"binding","omit_if_missing":true,"select":{"from":"steps","key":"piece-format#read","path":"output.picture_format"}},"run":{"$kind":"binding","select":{"from":"start","path":"start_id"}},"spec":{"$kind":"binding","omit_if_missing":true,"select":{"from":"steps","key":"edit#fix","path":"output.spec"}},"timeline":{"$kind":"binding","omit_if_missing":true,"select":{"from":"steps","key":"edit#fix","path":"output.timeline"}},"words":{"$kind":"binding","omit_if_missing":true,"select":{"from":"steps","key":"edit#fix","path":"output.words"}},"words_folder":{"$kind":"binding","select":{"from":"literal","value":null},"transform":[{"args":{"values":[{"$kind":"binding","omit_if_missing":true,"select":{"from":"steps","key":"edit#fix","path":"output.words_folder"}},{"$kind":"binding","omit_if_missing":true,"select":{"from":"steps","key":"edit#answer","path":"output.words_folder"}}]},"op":"op:core.coalesce"}]}}]},"op":"op:core.coalesce"}]},"submit":{"properties":{"clip_quality":{"type":"object"},"clip_quality_ready":{"type":"boolean"},"cut":{"type":"string"},"format_row":{"type":"string"},"gather_route":{"enum":["piece-format-refused","lip-sync","after-lips","no-kept-cut"]},"lip_sync":{"description":"The request of tool:measure-lip-sync-of-a-piece","type":"object"},"lip_sync_ready":{"type":"boolean"},"made_by_this_run":{"type":"boolean"},"measure":{"type":"boolean"},"motion":{"description":"The piece's visual-format row by aspect: format, reference, bar_row, bar","type":"object"},"no_kept_cut_error":{"description":"Why the cut is not measured: no kept thing of kind cut or render names this run's edit step for its identity","type":"string"},"not_run":{"type":"array"},"request":{"type":"object"},"rows":{"type":"object"}},"required":["measure","made_by_this_run","cut","not_run"],"type":"object"}},"name":"python3"},"id":"checks#regather","kind":"ask"});
const recutFixed=()=>correctedDefinition(recutFixture,recutRule).definition;
test('recut gather retains the two actual direct check requirement snapshots',()=>{
 const step=recutFixed().steps.find(s=>s.id==='checks#regather');
 const p=step.config.input.argv[2];
 const r=spawnSync('python3',['-I','-c','import sys; compile(sys.stdin.read(), "<regather>", "exec")'],{input:p,encoding:'utf8'});
 assert.equal(r.status,0,r.stderr);
 assert.ok(p.includes("effective_requirements.append(bar[0]['snapshot'])"));
 assert.ok(p.includes("effective_requirements.append(got[0]['snapshot'])"));
 assert.equal(step.config.input.submit.properties.effective_requirements.type,'array');
 const sql=recutFixed().steps.find(s=>s.id==='checks#reverdicts').config.input.sql;
 assert.ok(sql.includes("p.gathered->'effective_requirements'"));
 assert.ok(sql.includes("req.effective_requirement IS NOT NULL AND r.x->>'check'=req.check_id"));
 assert.ok(sql.includes("jsonb_build_object('effective_requirement',pick.effective_requirement)"));
});
const routeOf=definition=>definition.steps.find(s=>s.id==='fix#route');
const recutId='1f:'+'a'.repeat(64), wrongId='1f:'+'b'.repeat(64);
const positiveProof=()=>({proof_bound:true,checked_recut:recutId,written:1,no_result:[],verdicts:[{cut:recutId,check:'example-check',passed:true}]});
function executeRoute(definition,overrides={}) {
 const program=routeOf(definition).config.input.argv[2];
 const marker='max_rounds, budget_why = budget()';
 assert.equal(program.split(marker).length,2);
 const controlled=program.replace(marker,'max_rounds, budget_why = 1, None');
 const given={round:0,before:['example-check'],before_results:[],results:[],ready:[recutId],cannot_fix:[],verdict_proof:positiveProof(),...overrides};
 const result=spawnSync('python3',['-I','-c',controlled],{input:JSON.stringify(given),encoding:'utf8',timeout:10000});
 assert.equal(result.status,0,result.stderr||String(result.error||''));
 return JSON.parse(result.stdout);
}
test('recut correction verifies original and resulting step hashes; reapply is idempotent',()=>{
 const saved=structuredClone(recutFixture);
 for(const part of recutRule.steps)assert.equal(hash(recutFixture.steps.find(s=>s.id===part.step)),part.original_step_sha256);
 const fixed=recutFixed();
 for(const part of recutRule.steps)assert.equal(hash(fixed.steps.find(s=>s.id===part.step)),part.corrected_step_sha256);
 assert.deepEqual(recutFixture,saved);
 assert.equal(correctedDefinition(fixed,recutRule).changed,false);
 const route=routeOf(fixed);
 assert.deepEqual(route.config.input.stdin.transform[0].args.values[0].verdict_proof.select,{from:'steps',key:'checks#reverdicts',path:'output.rows.0'});
});
test('exact bound passing recut reaches done',()=>{
 const r=executeRoute(recutFixed());assert.equal(r.decision,'done');assert.deepEqual(r.ready,[recutId]);
});
test('original route reproduces false completion without evidence or after refused recut',()=>{
 assert.equal(executeRoute(recutFixture,{verdict_proof:null}).decision,'done');
 assert.equal(executeRoute(recutFixture,{cannot_fix:[{check:'example-check',owner:{kind:'finding',id:'existing-finding'}}]}).decision,'done');
});
for(const [label,overrides] of [
 ['missing proof',{verdict_proof:null}],
 ['unbound proof',{verdict_proof:{...positiveProof(),proof_bound:false}}],
 ['empty verdicts',{verdict_proof:{...positiveProof(),written:0,verdicts:[]}}],
 ['count mismatch',{verdict_proof:{...positiveProof(),written:2}}],
 ['wrong verdict cut',{verdict_proof:{...positiveProof(),verdicts:[{cut:wrongId,check:'example-check',passed:true}]}}],
 ['missing required result',{verdict_proof:{...positiveProof(),no_result:[{cut:recutId,check:'missing'}]}}],
 ['negative verdict',{verdict_proof:{...positiveProof(),verdicts:[{cut:recutId,check:'example-check',passed:false}]}}],
 ['wrong ready cut',{ready:[wrongId]}],
 ['missing ready cut',{ready:[]}],
 ['refused recut with missing prior failures',{cannot_fix:[{check:'example-check',owner:{kind:'finding',id:'existing-finding'}}]}],
 ['malformed refusal',{cannot_fix:['refused']}],
]){
 test('recut holds on '+label,()=>{
  const r=executeRoute(recutFixed(),overrides);
  assert.equal(r.decision,'waiting_on_tool');
  assert.deepEqual(r.ready,[]);
  assert.ok(r.failed_ids.length>0);
  if(label==='refused recut with missing prior failures')assert.equal(r.waiting_on,'finding:existing-finding');
 });
}

/* Exact live presentation gate as read on 2026-12-12, immutable test fixture.
 * SQL behavior was tested separately in the owner's database with rollback-only synthetic cases. */
const presentationRule=correction('presentation-gate-refuses-missing-framing-scope');
const presentationFixture={steps:[{
  "config": {
    "context": {
      "step_id": "checks#presentation-gate",
      "title": "Check final presentation evidence covers every current ready render and actual used window"
    },
    "input": {
      "database": "trillion_x_pursuits_for_who_runs_it",
      "params": [
        {
          "$kind": "binding",
          "select": {
            "from": "steps",
            "key": "checks#presentation",
            "path": "output"
          },
          "transform": [
            {
              "args": {
                "format": "json"
              },
              "op": "op:core.stringify"
            }
          ]
        },
        {
          "$kind": "binding",
          "select": {
            "from": "literal",
            "value": null
          },
          "transform": [
            {
              "args": {
                "values": [
                  {
                    "$kind": "binding",
                    "omit_if_missing": true,
                    "select": {
                      "from": "steps",
                      "key": "checks#gate#again",
                      "path": "output.ready_passed"
                    }
                  },
                  {
                    "$kind": "binding",
                    "omit_if_missing": true,
                    "select": {
                      "from": "steps",
                      "key": "checks#gate",
                      "path": "output.ready_passed"
                    }
                  },
                  []
                ]
              },
              "op": "op:core.coalesce"
            },
            {
              "args": {
                "format": "json"
              },
              "op": "op:core.stringify"
            }
          ]
        },
        {
          "$kind": "binding",
          "select": {
            "from": "steps",
            "key": "check-words#content-contract",
            "path": "output.rows.0"
          },
          "transform": [
            {
              "args": {
                "format": "json"
              },
              "op": "op:core.stringify"
            }
          ]
        }
      ],
      "sql": "WITH prior AS (WITH p AS(SELECT $1::jsonb r,$2::jsonb ready,$3::jsonb contract),\ntests AS(\nSELECT 'current-rules' id,coalesce(r->>'rule_revision'=contract->>'rule_revision' AND length(r->>'reviewer')>0,false) passed FROM p\nUNION ALL SELECT 'every-ready-render-examined',jsonb_array_length(ready)>0 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(ready) cut WHERE (SELECT count(*) FROM jsonb_array_elements(coalesce(r->'cuts','[]')) c WHERE c->>'cut'=cut)<>1) FROM p\nUNION ALL SELECT 'source-bound-final-presentation',NOT EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(r->'cuts','[]')) c WHERE NOT(ready ? (c->>'cut')) OR coalesce(c->>'render_manifest','') !~ '^1f:[0-9a-f]{64}$' OR coalesce(c->>'words_report','') !~ '^1f:[0-9a-f]{64}$' OR coalesce(c->>'frame_review','') !~ '^1f:[0-9a-f]{64}$' OR coalesce((c->>'spoken_source_credits')::integer,-1)<>0 OR coalesce((c->>'visual_source_credits')::integer,-1)<>0 OR coalesce((c->>'opening_matches')::boolean,false)<>true) FROM p\nUNION ALL SELECT 'framing-is-window-specific',NOT EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(r->'cuts','[]')) c WHERE\nCASE WHEN coalesce((c->'framing'->>'applies')::boolean,false) THEN\nc->'framing'->>'scope'<>'window' OR jsonb_array_length(coalesce(c->'framing'->'render_segment_ids','[]'))=0 OR\nEXISTS(SELECT 1 FROM jsonb_array_elements_text(coalesce(c->'framing'->'render_segment_ids','[]')) seg WHERE (SELECT count(*) FROM jsonb_array_elements(coalesce(c->'framing'->'segment_evidence','[]')) e WHERE e->>'segment_id'=seg)<>1) OR\nEXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(c->'framing'->'segment_evidence','[]')) e WHERE NOT(coalesce(c->'framing'->'render_segment_ids','[]') ? (e->>'segment_id')) OR coalesce(e->>'evidence','') !~ '^1f:[0-9a-f]{64}$' OR (e->>'kind'='measured-movement' AND NOT(coalesce(c->'framing'->'used_window_ids','[]') ? (e->>'window_id')))) OR\nEXISTS(SELECT 1 FROM jsonb_array_elements_text(c->'framing'->'used_window_ids') used WHERE (SELECT count(*) FROM jsonb_array_elements(coalesce(c->'framing'->'windows','[]')) w WHERE w->>'id'=used)<>1) OR\nEXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(c->'framing'->'windows','[]')) w WHERE NOT(coalesce(c->'framing'->'used_window_ids','[]') ? (w->>'id')) OR coalesce((w->>'measured_frames')::integer,0)<1 OR coalesce((w->>'out_of_view_frames')::integer,-1)<>0 OR coalesce((w->>'fallback_due_to_other_window')::boolean,true) OR NOT coalesce((w->>'quality_passed')::boolean,false) OR coalesce(w->>'coverage_report','') !~ '^1f:[0-9a-f]{64}$' OR coalesce(w->>'quality_report','') !~ '^1f:[0-9a-f]{64}$' OR coalesce((w->>'end_s')::numeric,0)<=coalesce((w->>'start_s')::numeric,0))\nELSE coalesce(length(c->'framing'->>'not_applicable_because'),0)<30 OR c->'framing'->>'scope'<>'not-applicable' END) FROM p)\nSELECT bool_and(coalesce(passed,false)) AS passed,jsonb_agg(jsonb_build_object('id',id,'passed',coalesce(passed,false))) AS checks FROM tests), required(id) AS (VALUES ('word-picture-text-coherence'),('continuous-movement'),('horizontal-caption-alignment'),('owner-speech-pause-profile'),('no-unintended-repeat-audio'),('real-format-cta'),('motion-device-review')),\ncut AS (SELECT c FROM jsonb_array_elements(coalesce($1::jsonb->'cuts','[]'::jsonb)) c),\nevidence AS (SELECT c,e FROM cut CROSS JOIN LATERAL jsonb_array_elements(coalesce(c->'review_evidence','[]'::jsonb)) e),\njudged AS (\n SELECT c->>'cut' cut_id,e->>'check' check_id,\n coalesce(e->>'inspected_cut'=c->>'cut' AND coalesce(e->>'evidence','') ~ '^1f:[0-9a-f]{64}$' AND length(trim(coalesce(e->>'reason','')))>29 AND\n CASE \n WHEN e->>'status'='not-applicable' THEN e->>'check' IN ('continuous-movement','horizontal-caption-alignment','owner-speech-pause-profile','no-unintended-repeat-audio') AND e->'metrics'->>'scope_count'='0'\n WHEN e->>'status'<>'passed' THEN false\n WHEN e->>'check'='word-picture-text-coherence' THEN e->'metrics'->>'reviewed_spans' ~ '^[1-9][0-9]*$' AND e->'metrics'->>'unexplained_mismatches'='0'\n WHEN e->>'check'='continuous-movement' THEN e->'metrics'->>'measured_demonstrations' ~ '^[1-9][0-9]*$' AND e->'metrics'->>'unintended_interrupted_or_repeated_movements'='0'\n WHEN e->>'check'='horizontal-caption-alignment' THEN e->'metrics'->>'position_basis'='rendered-bounding-boxes' AND e->'metrics'->>'frame_width' ~ '^[1-9][0-9]*$' AND e->'metrics'->>'checked_caption_spans' ~ '^[1-9][0-9]*$' AND e->'metrics'->>'unexplained_offsets'='0'\n WHEN e->>'check'='owner-speech-pause-profile' THEN e->'metrics'->>'profile_evidence' ~ '^1f:[0-9a-f]{64}$' AND e->'metrics'->>'real_source_boundary_samples' ~ '^[1-9][0-9]*$' AND e->'metrics'->>'joins_reviewed' ~ '^[1-9][0-9]*$' AND e->'metrics'->>'unresolved_joins'='0' AND e->'metrics'->>'fixed_global_gap'='false'\n WHEN e->>'check'='no-unintended-repeat-audio' THEN e->'metrics'->>'final_mix_listened'='true' AND e->'metrics'->>'unresolved_repeated_artifacts'='0' AND (e->'metrics'->>'problem_reported'='false' OR (e->'metrics'->>'problem_reported'='true' AND e->'metrics'->>'source_stems_compared'='true'))\n WHEN e->>'check'='real-format-cta' THEN length(trim(coalesce(e->'metrics'->>'requested_action','')))>0 AND length(trim(coalesce(e->'metrics'->>'benefit','')))>0 AND length(trim(coalesce(e->'metrics'->>'format_rule_id','')))>0 AND e->'metrics'->>'required_placements_satisfied'='true' AND jsonb_array_length(coalesce(e->'metrics'->'actual_locations','[]'::jsonb))>0 AND e->'metrics'->>'future_claims_supported'='true'\n WHEN e->>'check'='motion-device-review' THEN e->'metrics'->>'library_search_evidence' ~ '^1f:[0-9a-f]{64}$' AND e->'metrics'->>'candidates_considered' ~ '^[1-9][0-9]*$' AND e->'metrics'->>'decision' IN ('use','omit') AND e->'metrics'->>'asset_use_revision'='asset-use-l082-20261207-r10' AND e->'metrics'->>'asset_decisions_evidence' ~ '^1f:[0-9a-f]{64}$' AND e->'metrics'->>'asset_cues_reviewed' ~ '^[0-9]+$' AND e->'metrics'->>'unresolved_asset_uses'='0'\n ELSE false END,false) passed\n FROM evidence\n),\ntest AS (SELECT EXISTS(SELECT 1 FROM cut) AND NOT EXISTS (\n SELECT 1 FROM cut CROSS JOIN required WHERE jsonb_array_length(coalesce(c->'review_evidence','[]'::jsonb))<>7 OR\n (SELECT count(*) FROM judged j WHERE j.cut_id=c->>'cut' AND j.check_id=required.id AND j.passed)<>1\n ) passed)\nSELECT prior.passed AND test.passed AS passed, prior.checks||jsonb_build_array(jsonb_build_object('id','current-render-complete-review-evidence','passed',test.passed)) AS checks FROM prior CROSS JOIN test"
    },
    "name": "tool:run-sql-in-my-database"
  },
  "id": "checks#presentation-gate",
  "kind": "ask"
}],edges:[]};
test('presentation gate correction changes only the two reviewed scope comparisons',()=>{
 const before=structuredClone(presentationFixture);
 const part=presentationRule.steps[0];
 assert.equal(hash(before.steps[0]),part.original_step_sha256);
 const fixed=correctedDefinition(before,presentationRule);
 assert.equal(fixed.changed,true);
 assert.equal(hash(fixed.definition.steps[0]),part.corrected_step_sha256);
 const expected=structuredClone(before);
 for(const change of part.changes){
  assert.equal(expected.steps[0].config.input.sql.split(change.text_before).length,2);
  expected.steps[0].config.input.sql=expected.steps[0].config.input.sql.replace(change.text_before,change.text_after);
 }
 assert.deepEqual(fixed.definition,expected);
 assert.deepEqual(before,presentationFixture);
 assert.equal(correctedDefinition(fixed.definition,presentationRule).changed,false);
});
test('presentation gate correction refuses drift in the reviewed step',()=>{
 const changed=structuredClone(presentationFixture);
 changed.steps[0].config.context.title+=' changed';
 const saved=structuredClone(changed);
 assert.throws(()=>correctedDefinition(changed,presentationRule),/step_changed/);
 assert.deepEqual(changed,saved);
});

/* Exact live acceptance step, read 2026-12-12. No acceptance side effects. */
const acceptanceRule=correction('review-accept-uses-kept-project-thing');
const acceptanceFixture={steps:[{
  "config": {
    "context": {
      "do": "When the person the run acts for passed a version in their own words at review (a passing review with said, read back by the review gate), mark that version accepted on the piece's one history: tool:merge-changes-from-branches {op: branch, database, thing: project_folder:PIECE_ID, from: that version id, names: [release/accepted/ and the 8 hex after 1f: of that id]}, the same mark workflow:make-one-piece-of-content-from-audience-to-publish makes at its accept step. ref_rule:*:release-accepted-is-frozen lets nobody move it afterwards; an answer refused because the ref already exists means that version was accepted before. The mark is the seed of everything after the edit: its statements row reaches the pursuit's row_changes and every workflow row whose fires_when matches a release/accepted ref made starts its own run (Brian, Dec 10 2026: one seed \"is supposed to go down many branches and leaves ... automatically triggered ... no one is triggering these things manually\").",
      "step_id": "review#accept",
      "title": "Mark the version the person accepted"
    },
    "input": {
      "by": {
        "$kind": "binding",
        "resolve_nested_bindings": true,
        "select": {
          "from": "literal",
          "value": null
        },
        "transform": [
          {
            "args": {
              "values": [
                "workflow:make-one-piece-edit run ",
                {
                  "$kind": "binding",
                  "select": {
                    "from": "start",
                    "path": "start_id"
                  }
                },
                " review by the person"
              ]
            },
            "op": "op:core.concat"
          }
        ]
      },
      "database": {
        "$kind": "binding",
        "select": {
          "from": "input",
          "path": "database"
        }
      },
      "from": {
        "$kind": "binding",
        "select": {
          "from": "steps",
          "key": "review",
          "path": "output"
        },
        "transform": [
          {
            "args": {
              "predicate": [
                {
                  "args": {
                    "path": "passed"
                  },
                  "op": "op:core.get_path"
                },
                {
                  "args": {
                    "value": true
                  },
                  "op": "op:core.equals"
                }
              ]
            },
            "op": "op:core.filter_where"
          },
          {
            "args": {
              "predicate": [
                {
                  "args": {
                    "path": "said"
                  },
                  "op": "op:core.get_path"
                },
                {
                  "op": "op:core.is_not_null"
                }
              ]
            },
            "op": "op:core.filter_where"
          },
          {
            "op": "op:core.first"
          },
          {
            "args": {
              "path": "version"
            },
            "op": "op:core.get_path"
          }
        ]
      },
      "names": [
        {
          "$kind": "binding",
          "resolve_nested_bindings": true,
          "select": {
            "from": "literal",
            "value": null
          },
          "transform": [
            {
              "args": {
                "values": [
                  "release/accepted/",
                  {
                    "$kind": "binding",
                    "select": {
                      "from": "steps",
                      "key": "review",
                      "path": "output"
                    },
                    "transform": [
                      {
                        "args": {
                          "predicate": [
                            {
                              "args": {
                                "path": "passed"
                              },
                              "op": "op:core.get_path"
                            },
                            {
                              "args": {
                                "value": true
                              },
                              "op": "op:core.equals"
                            }
                          ]
                        },
                        "op": "op:core.filter_where"
                      },
                      {
                        "args": {
                          "predicate": [
                            {
                              "args": {
                                "path": "said"
                              },
                              "op": "op:core.get_path"
                            },
                            {
                              "op": "op:core.is_not_null"
                            }
                          ]
                        },
                        "op": "op:core.filter_where"
                      },
                      {
                        "op": "op:core.first"
                      },
                      {
                        "args": {
                          "path": "version"
                        },
                        "op": "op:core.get_path"
                      },
                      {
                        "args": {
                          "pattern": "^1f:",
                          "replacement": ""
                        },
                        "op": "op:core.text_regex_replace"
                      },
                      {
                        "args": {
                          "count": 8
                        },
                        "op": "op:core.left"
                      }
                    ]
                  }
                ]
              },
              "op": "op:core.concat"
            }
          ]
        }
      ],
      "op": "branch",
      "run": {
        "$kind": "binding",
        "select": {
          "from": "start",
          "path": "start_id"
        }
      },
      "thing": {
        "$kind": "binding",
        "resolve_nested_bindings": true,
        "select": {
          "from": "literal",
          "value": null
        },
        "transform": [
          {
            "args": {
              "values": [
                "project_folder:",
                {
                  "$kind": "binding",
                  "select": {
                    "from": "input",
                    "path": "piece_id"
                  }
                }
              ]
            },
            "op": "op:core.concat"
          }
        ]
      }
    },
    "name": "tool:merge-changes-from-branches"
  },
  "id": "review#accept",
  "kind": "ask"
}],edges:[]};
test('acceptance uses the kept canonical project, preserving the review and version bindings',()=>{
 const before=structuredClone(acceptanceFixture);
 const part=acceptanceRule.steps[0];
 assert.equal(hash(before.steps[0]),part.original_step_sha256);
 const fixed=correctedDefinition(before,acceptanceRule);
 assert.equal(fixed.changed,true);
 assert.equal(hash(fixed.definition.steps[0]),part.corrected_step_sha256);
 const expected=structuredClone(before);
 expected.steps[0].config.input.thing={$kind:'binding',select:{from:'steps',key:'edit#keep',path:'output.piece'}};
 expected.steps[0].config.context.do=fixed.definition.steps[0].config.context.do;
 assert.deepEqual(fixed.definition,expected);
 assert.deepEqual(before,acceptanceFixture);
 assert.equal(correctedDefinition(fixed.definition,acceptanceRule).changed,false);
});
test('acceptance correction refuses drift without altering the definition',()=>{
 const changed=structuredClone(acceptanceFixture);
 changed.steps[0].config.context.title+=' changed';
 const saved=structuredClone(changed);
 assert.throws(()=>correctedDefinition(changed,acceptanceRule),/step_changed/);
 assert.deepEqual(changed,saved);
});


/* Exact live deterministic check steps read 2026-12-12. The fixed route must execute
 * the same checked-in program, with stdin unchanged and no retired path fallback. */
import {fileURLToPath as installedCheckURLToPath} from 'node:url';
const installedCheckRoot=installedCheckURLToPath(new URL('../../../',import.meta.url));
const installedCheckFixtures=[
  {
    "recipe": "workflow:judge-script-coverage",
    "path": "tools/judge-script-coverage/do-work/judge_script_coverage.py",
    "step": {
      "config": {
        "context": {
          "step_id": "align",
          "title": "Each script line matched to its best take and measured: words in order, dropped, added, restarts, fillers, pause, pace"
        },
        "input": {
          "argv": [
            "-I",
            "/Users/brianakhtar/.trillion/places/trillion-workshop/tools/judge-script-coverage/do-work/judge_script_coverage.py"
          ],
          "do": "Match every script line to the words the recordings hold and measure each take (deterministic).",
          "stdin": {
            "$kind": "binding",
            "resolve_nested_bindings": true,
            "select": {
              "from": "literal",
              "value": 0
            },
            "transform": [
              {
                "args": {
                  "values": [
                    {
                      "examples": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "read-takes",
                          "path": "output.examples"
                        }
                      },
                      "lines": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "read-takes",
                          "path": "output.lines"
                        }
                      },
                      "mode": "align",
                      "recordings": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "read-takes",
                          "path": "output.recordings"
                        }
                      },
                      "rubric": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "read-takes",
                          "path": "output.rubric"
                        }
                      }
                    }
                  ]
                },
                "op": "op:core.coalesce"
              }
            ]
          },
          "submit": {
            "required": [
              "passed",
              "rows"
            ],
            "type": "object"
          }
        },
        "name": "python3"
      },
      "id": "align",
      "kind": "ask"
    }
  },
  {
    "recipe": "workflow:judge-script-coverage",
    "path": "tools/judge-script-coverage/do-work/judge_script_coverage.py",
    "step": {
      "config": {
        "context": {
          "step_id": "verdicts",
          "title": "Per line: good take, redo or missing; the card lists the redo and missing lines in script order"
        },
        "input": {
          "argv": [
            "-I",
            "/Users/brianakhtar/.trillion/places/trillion-workshop/tools/judge-script-coverage/do-work/judge_script_coverage.py"
          ],
          "do": "Fold the delivery verdicts into the per-line rows and make the re-record card (deterministic).",
          "stdin": {
            "$kind": "binding",
            "resolve_nested_bindings": true,
            "select": {
              "from": "literal",
              "value": 0
            },
            "transform": [
              {
                "args": {
                  "values": [
                    {
                      "aligned": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "align",
                          "path": "output"
                        }
                      },
                      "mode": "verdicts",
                      "model": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "judge-delivery",
                          "path": "output"
                        }
                      }
                    }
                  ]
                },
                "op": "op:core.coalesce"
              }
            ]
          },
          "submit": {
            "required": [
              "passed",
              "rows",
              "card",
              "clone",
              "counts"
            ],
            "type": "object"
          }
        },
        "name": "python3"
      },
      "id": "verdicts",
      "kind": "ask"
    }
  },
  {
    "recipe": "workflow:make-one-piece-of-content-from-audience-to-publish",
    "path": "tools/check-a-script-teaches-one-topic/do-work/check_a_script_teaches_one_topic.py",
    "step": {
      "config": {
        "context": {
          "step_id": "script#one-topic",
          "title": "The piece teaches one topic, the one format#answer marks 'this'"
        },
        "input": {
          "argv": [
            "-I",
            "/Users/brianakhtar/.trillion/places/trillion-workshop/tools/check-a-script-teaches-one-topic/do-work/check_a_script_teaches_one_topic.py"
          ],
          "do": "Check that the script teaches exactly one topic: the one format#answer's topics marks piece 'this', named by the script and by every beat. Runs tool:check-a-script-teaches-one-topic (Workshop 52b4df8f2, placed) directly on this computer; no AI turn.",
          "name": "python3",
          "stdin": {
            "$kind": "binding",
            "resolve_nested_bindings": true,
            "select": {
              "from": "literal",
              "value": 0
            },
            "transform": [
              {
                "args": {
                  "values": [
                    {
                      "answer": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "script#answer",
                          "path": "output"
                        }
                      },
                      "format": {
                        "$kind": "binding",
                        "select": {
                          "from": "steps",
                          "key": "format#answer",
                          "path": "output"
                        }
                      }
                    }
                  ]
                },
                "op": "op:core.coalesce"
              }
            ]
          },
          "submit": {
            "properties": {
              "beats": {
                "type": "integer"
              },
              "problems": {
                "items": {
                  "type": "string"
                },
                "type": "array"
              },
              "topic": {},
              "topics": {
                "type": "integer"
              }
            },
            "required": [
              "problems"
            ],
            "type": "object"
          }
        },
        "name": "python3"
      },
      "id": "script#one-topic",
      "kind": "ask"
    }
  }
];
for(const [recipe,ruleName] of [["workflow:judge-script-coverage","script-coverage-checks-use-installed-workshop"],["workflow:make-one-piece-of-content-from-audience-to-publish","one-topic-check-uses-installed-workshop"]]){
 const rule=correction(ruleName);
 const rows=installedCheckFixtures.filter(x=>x.recipe===recipe);
 const before={steps:rows.map(x=>structuredClone(x.step)),edges:[]};
 const {definition}=correctedDefinition(before,rule);
 test(ruleName+' preserves every input binding and check result schema',()=>{
   for(const [i,row] of rows.entries()){
     const actual=definition.steps[i], expected=structuredClone(row.step);
     expected.config.name='sh';
     expected.config.input.argv=actual.config.input.argv;
     if(Object.hasOwn(expected.config.input,'name'))expected.config.input.name='sh';
     assert.deepEqual(actual,expected);
     assert.equal(hash(actual),rule.steps[i].corrected_step_sha256);
     assert.ok(!JSON.stringify(actual.config.input.argv).includes('/.trillion/places/'));
   }
   assert.equal(correctedDefinition(definition,rule).changed,false);
   const drift=structuredClone(before);drift.steps[0].config.input.do+=' changed';
   assert.throws(()=>correctedDefinition(drift,rule),/step_changed/);
 });
 for(const [i,row] of rows.entries()){
   const step=definition.steps[i];
   const good={answer:{topic:'timing',beats:[{id:'a',topic:'timing'}]},format:{topics:[{topic:'timing',piece:'this'}]}};
   const bad={answer:{topic:'timing',beats:[{id:'a',topic:'power'}]},format:good.format};
   const inputs=row.step.id==='align'?[{mode:'align',lines:[{id:'a',text:'hello world'}],recordings:[{identity:'fixture',words:[{text:'hello',start:0,end:.4},{text:'world',start:.4,end:.8}]}]},{mode:'align',lines:[],recordings:[]}]:row.step.id==='verdicts'?[{mode:'verdicts',aligned:{rows:[{id:'a',say:'hello',verdict:'judge'}]},model:{verdicts:[{id:'a',verdict:'pass'}]}},{mode:'verdicts',aligned:{rows:[]}}]:[good,bad];
   const invoke=(env,input)=>spawnSync(step.config.name,step.config.input.argv,{env,input:JSON.stringify(input),encoding:'utf8',timeout:10000});
   test(row.step.id+' installed route returns identical actual checker results',()=>{
     for(const input of inputs){
       const expected=spawnSync('python3',['-I',installedCheckRoot+row.path],{input:JSON.stringify(input),encoding:'utf8',timeout:10000});
       const actual=invoke({...process.env,WF_WORKSHOP_PLACE:installedCheckRoot},input);
       assert.equal(expected.status,0,expected.stderr);
       assert.equal(actual.status,0,actual.stderr);
       assert.deepEqual(JSON.parse(actual.stdout),JSON.parse(expected.stdout));
     }
   });
   test(row.step.id+' refuses absent or unavailable installed Workshop',()=>{
     const env={...process.env};delete env.WF_WORKSHOP_PLACE;
     assert.notEqual(invoke(env,inputs[0]).status,0);
     assert.notEqual(invoke({...env,WF_WORKSHOP_PLACE:'/no-such-preserve-verify-workshop'},inputs[0]).status,0);
   });
 }
}

/* The read-takes owner SQL route is applied after the installed-checker route. */
const transcriptReaderRule=correction('script-coverage-read-takes-through-owner-sql');
const readTakesFixture={
  "config": {
    "context": {
      "step_id": "read-takes",
      "title": "The timed words of each recording the piece was filmed on, from the owner's transcripts"
    },
    "input": {
      "argv": [
        "-I",
        "-c",
        "\"\"\"read-takes of workflow:judge-script-coverage, run directly on this computer. stdin = the run's input {database, recordings: [Files identity], lines}.\nReads, from the owner's own database by its held connection name, the timed words of each recording (transcript_segment.words of the entry whose media_ref is\nthe identity). A recording with no transcript is listed in `no_words`, never guessed. Prints {lines, recordings: [{identity, label, words}], no_words}.\"\"\"\nimport json, sys\nsys.path.insert(0, '/Users/brianakhtar/dev/ai-command-center/.claude/hooks/lib')\nsys.path.insert(0, \"/Users/brianakhtar/.trillion/places/trillion-workshop/tools/run-sql-in-my-database/do-work\"); from sql_here import connect\ng = json.load(sys.stdin)\nconn = connect(g['database'] + '-connection')\nrecs, none = [], []\ntry:\n    cur = conn.cursor()\n    for ident in g['recordings']:\n        cur.execute(\"SELECT e.label, s.words::text FROM public.transcript_segment s JOIN public.transcript_entry e ON e.id = s.transcript_ref WHERE e.media_ref = %s ORDER BY s.start_ms::numeric\", (ident,))\n        rows = cur.fetchall()\n        words = sorted([{'text': w['text'], 'start': w['start'], 'end': w['end']} for _, ws in rows for w in json.loads(ws)], key=lambda w: w['start'])\n        if words:\n            recs.append({'identity': ident, 'label': rows[0][0], 'words': words})\n        else:\n            none.append(ident)\nfinally:\n    conn.close()\nprint(json.dumps({'lines': g['lines'], 'recordings': recs, 'no_words': none, 'rubric': g.get('rubric'), 'examples': g.get('examples') or []}))\n"
      ],
      "do": "Read the timed words of every recording of the piece from the owner's own transcripts (no model). Before judging or marking any take, read the owner's notes for the shoot (standing_rule:ethos-owner-quality-note-applies-only-to-the-part-he-names and the editorial_note rows about it): a quality note applies only to the part the owner names, so hold only that kind of take.",
      "stdin": {
        "$kind": "binding",
        "resolve_nested_bindings": true,
        "select": {
          "from": "literal",
          "value": 0
        },
        "transform": [
          {
            "args": {
              "values": [
                {
                  "database": {
                    "$kind": "binding",
                    "select": {
                      "from": "input",
                      "path": "database"
                    }
                  },
                  "examples": {
                    "$kind": "binding",
                    "select": {
                      "from": "input",
                      "path": "examples"
                    }
                  },
                  "lines": {
                    "$kind": "binding",
                    "select": {
                      "from": "input",
                      "path": "lines"
                    }
                  },
                  "recordings": {
                    "$kind": "binding",
                    "select": {
                      "from": "input",
                      "path": "recordings"
                    }
                  },
                  "rubric": {
                    "$kind": "binding",
                    "select": {
                      "from": "input",
                      "path": "rubric"
                    }
                  }
                }
              ]
            },
            "op": "op:core.coalesce"
          }
        ]
      },
      "submit": {
        "required": [
          "lines",
          "recordings",
          "no_words"
        ],
        "type": "object"
      }
    },
    "name": "python3"
  },
  "id": "read-takes",
  "kind": "ask"
};
const readTakesBefore=()=>({steps:[structuredClone(readTakesFixture),...installedCheckFixtures.filter(x=>x.recipe==='workflow:judge-script-coverage').map(x=>structuredClone(x.step))],edges:[{from:'read-takes',to:'align',kind:'always'}]});
test('transcript owner SQL route preserves exact bindings, checker and edge',()=>{
 const first=correctedDefinition(readTakesBefore(),correction('script-coverage-checks-use-installed-workshop')).definition;
 const saved=structuredClone(first);
 const fixed=correctedDefinition(first,transcriptReaderRule);
 assert.equal(fixed.changed,true);
 assert.deepEqual(first,saved);
 const [read,align,verdicts]=fixed.definition.steps;
 assert.equal(read.config.name,'tool:run-sql-in-my-database');
 assert.deepEqual(read.config.input.database,{$kind:'binding',select:{from:'input',path:'database'}});
 const param=structuredClone(readTakesFixture.config.input.stdin);
 param.transform.push({op:'op:core.stringify',args:{format:'json'}});
 assert.deepEqual(read.config.input.params,[param]);
 assert.deepEqual(Object.keys(read.config.input).sort(),['database','params','sql']);
 assert.equal(read.config.context.do,readTakesFixture.config.input.do);
 assert.equal(align.config.name,'sh');
 const expected=structuredClone(first.steps[1]);
 for(const v of Object.values(expected.config.input.stdin.transform[0].args.values[0]))
  if(v?.select?.key==='read-takes')v.select.path=v.select.path.replace(/^output\./,'output.rows.0.');
 assert.deepEqual(align,expected);
 assert.deepEqual(verdicts,first.steps[2]);
 assert.deepEqual(fixed.definition.edges,first.edges);
 assert.equal(correctedDefinition(fixed.definition,transcriptReaderRule).changed,false);
 assert.equal(hash(read),transcriptReaderRule.steps[0].corrected_step_sha256);
 assert.equal(hash(align),transcriptReaderRule.steps[1].corrected_step_sha256);
});
test('transcript owner SQL route refuses wrong correction order and altered owner scope',()=>{
 const before=readTakesBefore(), saved=structuredClone(before);
 assert.throws(()=>correctedDefinition(before,transcriptReaderRule),/step_changed/);
 assert.deepEqual(before,saved);
 const first=correctedDefinition(before,correction('script-coverage-checks-use-installed-workshop')).definition;
 first.steps[0].config.context.title+=' changed';
 const drift=structuredClone(first);
 assert.throws(()=>correctedDefinition(first,transcriptReaderRule),/step_changed/);
 assert.deepEqual(first,drift);
});


test('initial direct measurement writer uses captured requirement only for the exact current kind and check',()=>{
 const sql=correctedDefinition(fixture(),rule).definition.steps[2].config.input.sql;
 assert.ok(sql.includes("count(*)=1 AND bool_and(s.x=jsonb_build_object("));
 assert.ok(sql.includes("s.x->>'kind'=q.kind AND s.x->>'check_id'=q.check_id"));
 assert.ok(sql.includes("req.effective_requirement IS NOT NULL AND r.x->>'check'=req.check_id"));
 assert.ok(sql.includes("jsonb_build_object('effective_requirement',pick.effective_requirement)"));
});
