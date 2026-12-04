import importlib.util
from pathlib import Path
import unittest

SOURCE=Path(__file__).resolve().parents[1]/"do-work"/"compose-source-bound-review.py"
spec=importlib.util.spec_from_file_location("source_bound_composer",SOURCE)
composer=importlib.util.module_from_spec(spec); spec.loader.exec_module(composer)

class CompositionTests(unittest.TestCase):
    def fixture(self):
        groups=[
            {"token_kind":"heading","text":"# Book","group_ordinal":0},
            {"token_kind":"paragraph","text":"Earlier words.","group_ordinal":1},
            {"token_kind":"heading","text":"## Topic","group_ordinal":2},
            {"token_kind":"paragraph","text":"First complete paragraph.","group_ordinal":3},
            {"token_kind":"heading","text":"### Detail","group_ordinal":4},
            {"token_kind":"table","text":"| A | B |\n|---|---|\n| 1 | 2 |","group_ordinal":5},
            {"token_kind":"heading","text":"## Next","group_ordinal":6},
            {"token_kind":"paragraph","text":"Next section.","group_ordinal":7},
        ]
        return groups

    def test_nested_heading_keeps_addressed_hierarchy_and_complete_descendant_scope(self):
        sections=composer.sections(self.fixture())
        topic=next(x for x in sections if x["heading"]["text"]=="## Topic")
        detail=next(x for x in sections if x["heading"]["text"]=="### Detail")
        self.assertEqual(topic["hierarchy"],["Book","Topic"])
        self.assertEqual([g["group_ordinal"] for g in topic["body"]],[3,4,5])
        self.assertEqual(detail["hierarchy"],["Book","Topic","Detail"])
        self.assertEqual([g["group_ordinal"] for g in detail["body"]],[5])

    def test_future_evidence_is_explicit_and_prior_context_does_not_include_target(self):
        groups=self.fixture(); heading=groups[2]
        prior=composer.prior_context(groups,heading)
        self.assertIn("Earlier words.",prior)
        self.assertIn("PRECEDING MANUSCRIPT EXCERPT",prior)
        self.assertIn("may establish target referents",prior)
        self.assertIn("not the complete earlier book",prior)
        self.assertNotIn("First complete paragraph.",prior)
        context=composer.section_context(["Book","Topic"],[groups[3]],1,2,3,prior)
        self.assertIn("not already-read knowledge",context)
        self.assertIn("future text",context)
        self.assertIn("following section evidence",prior)
        self.assertIn("CHUNK 1/2",context)
        self.assertIn("Every chunk is required",context)
        self.assertNotIn("| A | B |",context)

    def test_stale_readback_fails_closed(self):
        raw=b"# Title\n\nText.\n"
        readback={"schema":"documents-markdown-review-readback-v1","source":{"content_identity":"1f:"+"0"*64,"byte_length":len(raw)},"parser":{"round_trip":"passed"},"source_blocks":[],"current_document":{"blocks":[]}}
        with self.assertRaises(composer.Refused): composer.source_groups(readback,raw)

    def test_wrong_visible_child_mapping_fails_closed(self):
        raw=b"A\n"
        digest="1f:"+composer.b3(raw)
        readback={"schema":"documents-markdown-review-readback-v1","source":{"content_identity":digest,"byte_length":len(raw)},"parser":{"round_trip":"passed"},"source_blocks":[{"byte_start":0,"byte_end":1,"text":"A","token_index":9,"token_kind":"paragraph","visible_block_indexes":[0]}],"current_document":{"blocks":[{"source_block_index":8,"kind":"paragraph","content_identity":"x"}]}}
        with self.assertRaises(composer.Refused): composer.source_groups(readback,raw)

    def test_composed_request_uses_canonical_diagnostic_question_wire(self):
        groups=self.fixture()
        target=groups[2]
        target.update({"token_index":2,"token_kind":"heading","content_identity":"1f:"+"0"*64,
                       "byte_start":0,"byte_end":8,"visible_children":[]})
        criterion={"question":"Review this evidence.","options":["pass","fail","uncertain"]}
        composed=[]
        def count(_state,_question,include_ids=False):
            return (12,[1,2,3]) if include_ids else 12
        composer.case(composed,{"id":"fixture"},"voice",criterion,
                      {"reference_text":"Source","target_kind":"heading","target_text":"## Topic"},
                      [target],[],count)
        request=composed[0]["request"]
        q=request["adapter_input"]["questions"]["q"]
        self.assertEqual(q,{"type":"choice","instructions":"Review this evidence.",
                            "criteria":["pass","fail","uncertain"]})
        self.assertEqual(request["input_token_ids"],[1,2,3])

    def test_partitioned_heading_evidence_never_claims_whole_scope_review(self):
        self.assertEqual(composer.scope_status(1),"single_request_complete_scope")
        self.assertEqual(composer.scope_status(77),"partitioned_evidence_not_whole_scope")
        self.assertEqual(composer.scope_status(1,1),"incomplete_due_unassessable_groups")
        unsupported=composer.unsupported_group_record("compact75",{"group_ordinal":9,"token_kind":"list"},"no configured criterion for this raw group kind")
        self.assertFalse(unsupported["assessed"])

if __name__=="__main__": unittest.main()
