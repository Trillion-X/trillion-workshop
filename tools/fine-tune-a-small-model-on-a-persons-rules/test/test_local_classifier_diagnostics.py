"""No-model checks for caller DATA and shared adapter selection semantics."""
import json
import importlib.util
import math
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

DO_WORK = Path(__file__).resolve().parents[1] / "do-work"
sys.path.insert(0, str(DO_WORK))
from local_classifier_diagnostics import (compare_rowwise_and_batch, read_request_data,
                                          prepare_request_token_ids, request_field_identities,
                                          token_ids_identity)
import local_classifier_runtime as classifier_runtime
from local_classifier_runtime import load_local_classifier

DIAGNOSTIC = DO_WORK / "diagnose-local-classifier.py"
spec = importlib.util.spec_from_file_location("local_classifier_diagnostic_cli", DIAGNOSTIC)
diagnostic_cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(diagnostic_cli)


def clear_decider_modules():
    for name in tuple(sys.modules):
        if name == "decider" or name.startswith("decider."):
            del sys.modules[name]


class CallerDataTests(unittest.TestCase):
    def test_preserves_complete_prepared_request_and_captured_token_ids(self):
        revision = "a" * 40
        request = {
            "id": "opaque-case-1",
            "adapter_input": {
                "state": "Exact caller state bytes, including punctuation.",
                "model": "selected-model",
                "questions": {"question-1": {
                    "type": "choice", "instructions": "Exact question bytes?",
                    "criteria": {"option-a": None, "option-b": "exact option description"},
                    "caller_extension": {"reader_context": "Preserve the complete object without narrowing it."},
                }},
            },
            "input_token_ids": [11, 23, 42],
            "capture_extension": {"source": "caller DATA"},
        }
        data = {"schema": "local-classifier-diagnostic-v1", "model_path": f"/tmp/models/{revision}",
                "adapter_path": "/tmp/adapter", "base_revision": revision,
                "model_name": "selected-model", "requests": [request]}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "input.json"
            raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
            path.write_bytes(raw)
            parsed, readback = read_request_data(path)
            self.assertEqual(readback, raw)
            self.assertEqual(parsed["requests"][0], request)
            identities = request_field_identities(request)
            self.assertTrue(identities["adapter_input"].startswith("blake3:"))
            self.assertTrue(identities["captured_input_token_ids"].startswith("blake3:"))
            self.assertEqual(len(identities["questions"]), 1)

    def test_preflight_records_artifact_identities_without_inference(self):
        revision = "b" * 40
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            base = root / revision
            base.mkdir()
            package = base / "decider"
            package.mkdir()
            (package / "__init__.py").write_text("")
            infer_source = package / "infer.py"
            infer_source.write_text("class Decider: pass\n")
            adapter = root / "adapter"
            adapter.mkdir()
            (adapter / "adapter_config.json").write_text('{"r": 8}')
            (adapter / "adapter_model.safetensors").write_bytes(b"local test artifact")
            data = {"model_path": str(base), "adapter_path": str(adapter), "base_revision": revision,
                    "model_name": "selected-model", "requests": [{"id": "opaque-case",
                    "adapter_input": {"model": "selected-model", "state": "private fixture text",
                    "questions": {"q": {"instructions": "Which?", "criteria": ["A", "B"]}}},
                    "input_token_ids": [1, 2, 3]}]}
            raw = json.dumps(data).encode()
            clear_decider_modules()
            dependency = {"distribution": "peft", "version": "0.21.2",
                          "module_path": "/runtime/site-packages/peft/__init__.py",
                          "distribution_root": "/runtime/site-packages"}
            with patch.object(diagnostic_cli, "load_peft_dependency",
                              return_value=(object, object, dependency)):
                record = diagnostic_cli.preflight(data, raw)
        self.assertFalse(record["inference_performed"])
        self.assertTrue(record["decider_runtime_source"]["path"].endswith("/decider/infer.py"))
        self.assertEqual(record["decider_runtime_source"]["resolution"], "pinned-snapshot-first")
        self.assertEqual(record["base_identity"]["revision"], revision)
        self.assertTrue(record["adapter_identity"]["files"])
        self.assertEqual(record["adapter_runtime"], dependency)
        self.assertNotIn("private fixture text", json.dumps(record))

    def test_missing_peft_refuses_selected_adapter_before_pinned_model_resolution(self):
        revision = "c" * 40
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            base = root / revision
            base.mkdir()
            adapter = root / "adapter"
            adapter.mkdir()
            (adapter / "adapter_config.json").write_text('{"r": 8}')
            (adapter / "adapter_model.safetensors").write_bytes(b"local test artifact")
            data = {"model_path": str(base), "adapter_path": str(adapter), "base_revision": revision,
                    "model_name": "selected", "requests": []}
            missing = RuntimeError(
                "selected local adapter requires peft==0.21.2 in the classifier Python runtime")
            with patch.object(diagnostic_cli, "load_peft_dependency", side_effect=missing), \
                 patch.object(diagnostic_cli, "decider_source_reference",
                              side_effect=AssertionError("model source resolution must follow dependency preflight")):
                with self.assertRaisesRegex(RuntimeError, "requires peft==0.21.2"):
                    diagnostic_cli.preflight(data, json.dumps(data).encode())

    def test_base_only_preflight_is_explicit_and_does_not_fall_back_to_adapter(self):
        revision = "d" * 40
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            base = root / revision
            package = base / "decider"
            package.mkdir(parents=True)
            (package / "__init__.py").write_text("")
            (package / "infer.py").write_text("class Decider: pass\n")
            data = {"schema": "local-classifier-diagnostic-v1", "model_path": str(base),
                    "adapter_path": None, "base_revision": revision, "model_name": "base-only-model",
                    "requests": [{"id": "opaque-base", "adapter_input": {"model": "base-only-model",
                    "state": "state", "questions": {"q": {"type": "choice", "instructions": "?",
                    "criteria": ["A", "B"]}}}, "input_token_ids": [1, 2]}]}
            path = root / "base-data.json"
            raw = json.dumps(data).encode()
            path.write_bytes(raw)
            clear_decider_modules()
            parsed, readback = read_request_data(path)
            with patch.object(diagnostic_cli, "load_peft_dependency",
                              side_effect=AssertionError("base-only preflight must not require PEFT")):
                record = diagnostic_cli.preflight(parsed, readback)
        self.assertIsNone(parsed["adapter_path"])
        self.assertEqual(record["adapter_identity"], {"kind": "base-only", "files": []})
        self.assertFalse(record["inference_performed"])

    def test_invalid_explicit_adapter_fails_preflight_without_base_fallback(self):
        revision = "e" * 40
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            base = root / revision
            package = base / "decider"
            package.mkdir(parents=True)
            (package / "__init__.py").write_text("")
            (package / "infer.py").write_text("class Decider: pass\n")
            request = {"id": "opaque", "adapter_input": {"model": "selected", "state": "state",
                       "questions": {"q": {"type": "choice", "instructions": "?", "criteria": ["A", "B"]}}},
                       "input_token_ids": [1, 2]}
            data = {"schema": "local-classifier-diagnostic-v1", "model_path": str(base),
                    "adapter_path": str(root / "missing-adapter"), "base_revision": revision,
                    "model_name": "selected", "requests": [request]}
            with self.assertRaisesRegex(SystemExit, "adapter path must contain"):
                diagnostic_cli.preflight(data, json.dumps(data).encode())

    def test_invalid_adapter_values_never_select_base_only(self):
        revision = "f" * 40
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "data.json"
            for invalid in ("", " ", False, 0, [], {}):
                with self.subTest(adapter_path=invalid):
                    data = {"schema": "local-classifier-diagnostic-v1",
                            "model_path": f"/models/{revision}", "base_revision": revision,
                            "model_name": "selected", "adapter_path": invalid, "requests": []}
                    path.write_text(json.dumps(data))
                    with self.assertRaisesRegex(ValueError, "adapter_path must be null"):
                        read_request_data(path)

    def test_prepared_output_is_private_and_never_overwrites(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "requests.json"
            source.write_text("{}")
            target = root / "prepared.json"
            record = diagnostic_cli.write_prepared_output(target, source, {"prepared": True})
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
            self.assertEqual(record["mode"], "0600")
            with self.assertRaises(FileExistsError):
                diagnostic_cli.write_prepared_output(target, source, {"prepared": False})

    def test_rejects_unpinned_base_before_model_loading(self):
        data = {"schema": "local-classifier-diagnostic-v1", "model_path": "/models/latest",
                "adapter_path": "/adapter", "base_revision": "latest", "model_name": "selected",
                "requests": []}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "input.json"
            path.write_text(json.dumps(data))
            with self.assertRaisesRegex(ValueError, "pinned lowercase hexadecimal"):
                read_request_data(path)

    def test_rejects_multi_question_and_over_budget_captured_token_shapes(self):
        revision = "c" * 40
        base = {"schema": "local-classifier-diagnostic-v1", "model_path": f"/models/{revision}",
                "adapter_path": "/adapter", "base_revision": revision, "model_name": "selected",
                "requests": [{"id": "opaque", "adapter_input": {"model": "selected", "state": "state",
                "questions": {"one": {"type": "choice", "instructions": "?", "criteria": ["A", "B"]}}},
                "input_token_ids": [1]}]}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "input.json"
            base["requests"][0]["adapter_input"]["questions"]["two"] = {
                "type": "choice", "instructions": "?", "criteria": ["A", "B"]}
            path.write_text(json.dumps(base))
            with self.assertRaisesRegex(ValueError, "exactly one choice"):
                read_request_data(path)
            del base["requests"][0]["adapter_input"]["questions"]["two"]
            base["requests"][0]["input_token_ids"] = [1] * 4097
            path.write_text(json.dumps(base))
            with self.assertRaisesRegex(ValueError, "1 to 4096"):
                read_request_data(path)

    def test_token_fingerprint_keeps_real_vocabulary_ids_above_byte_range(self):
        ids = [32000, 128001, 257]
        self.assertEqual(token_ids_identity(ids), token_ids_identity([32000, 128001, 257]))
        self.assertNotEqual(token_ids_identity(ids), token_ids_identity([32000, 128, 1]))

    def test_token_preparation_is_separate_and_preserves_complete_request(self):
        request = {"id": "opaque-row", "adapter_input": {"state": "exact source state",
                    "model": "selected", "questions": {"q": {"type": "choice",
                    "instructions": "exact question", "criteria": ["one", "two", "three"],
                    "extra_context": {"joint_scope": "preserved"}}}},
                    "caller_metadata": {"keep": True}}
        data = {"schema": "local-classifier-diagnostic-v1", "model_path": "/snapshot/" + "a" * 40,
                "adapter_path": "/adapter", "base_revision": "a" * 40, "model_name": "selected",
                "requests": [request]}
        decider = SimpleNamespace(neutralize_none=True, isolated_levels=False)
        calls = []

        def planner(state, questions, selected):
            calls.append((state, questions, selected))
            return questions, [("q", "list", 0, 1)], [{"ids": [32000, 128001, 257], "slots": [0], "nopts": [3]}]

        prepared = prepare_request_token_ids(data, decider, "blake3:source", {"class": "fixture"}, planner)
        self.assertNotIn("input_token_ids", request)
        self.assertEqual(prepared["requests"][0]["input_token_ids"], [32000, 128001, 257])
        self.assertEqual(prepared["requests"][0]["caller_metadata"], {"keep": True})
        self.assertEqual(prepared["requests"][0]["adapter_input"]["questions"]["q"]["extra_context"],
                         {"joint_scope": "preserved"})
        self.assertFalse(prepared["preparation"]["model_weights_loaded"])
        self.assertEqual(prepared["preparation"]["plan_flags"]["neutralize_none"], True)
        self.assertEqual(len(calls), 1)


class SharedLoaderSelectionTests(unittest.TestCase):
    def torch(self):
        return SimpleNamespace(
            bfloat16="bf16", float32="f32",
            cuda=SimpleNamespace(is_available=lambda: False),
            backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
        )

    def test_default_base_route_stays_cpu_and_keeps_base_name(self):
        loaded = []

        class Model:
            def __init__(self):
                self.training = True

            def eval(self):
                self.training = False

        class Decider:
            def __init__(self, path, **kwargs):
                loaded.append((path, kwargs))
                self.name = "base-name"
                self.m = SimpleNamespace(lm=Model())

        with tempfile.TemporaryDirectory() as temporary:
            decider, device, dtype = load_local_classifier(
                temporary, torch_module=self.torch(), decider_type=Decider)
        self.assertEqual(device, "cpu")
        self.assertEqual(dtype, "bf16")
        self.assertEqual(decider.name, "base-name")
        self.assertFalse(decider.m.lm.training)
        self.assertEqual(loaded[0][0], temporary)

    def test_selected_adapter_and_name_use_one_eval_instance(self):
        loaded, peft_reads = [], []

        class Model:
            def __init__(self):
                self.training = True

            def eval(self):
                self.training = False

        class Decider:
            def __init__(self, path, **kwargs):
                loaded.append((path, kwargs))
                self.name = "base-name"
                self.m = SimpleNamespace(lm=Model())

        class Config:
            @staticmethod
            def from_pretrained(path, **kwargs):
                peft_reads.append(("config", path, kwargs))
                return object()

        class Peft:
            @staticmethod
            def from_pretrained(model, path, **kwargs):
                peft_reads.append(("weights", path, kwargs))
                return object()

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            adapter = root / "adapter"
            adapter.mkdir()
            (adapter / "adapter_config.json").write_text('{"r": 8}')
            (adapter / "adapter_model.safetensors").write_bytes(b"local test weights")
            decider, device, dtype = load_local_classifier(
                temporary, str(adapter), "selected-model", "", self.torch(), Decider, Config, Peft)
        self.assertEqual(device, "cpu")
        self.assertEqual(dtype, "bf16")
        self.assertEqual(decider.name, "selected-model")
        self.assertFalse(decider.m.lm.training)
        self.assertEqual(len(loaded), 1)
        self.assertEqual([one[0] for one in peft_reads], ["config", "weights"])
        self.assertTrue(all(one[2]["local_files_only"] for one in peft_reads))

    def test_peft_preflight_binds_exact_distribution_and_imported_source(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            module = SimpleNamespace(PeftConfig=object, PeftModel=object,
                                     __file__=str(root / "peft" / "__init__.py"))
            distribution = SimpleNamespace(version="0.21.2", locate_file=lambda _: root)
            with patch.object(classifier_runtime.metadata, "distribution", return_value=distribution), \
                 patch.object(classifier_runtime.importlib, "import_module", return_value=module):
                config_type, model_type, identity = classifier_runtime.load_peft_dependency()
        self.assertIs(config_type, object)
        self.assertIs(model_type, object)
        self.assertEqual(identity["version"], "0.21.2")
        self.assertTrue(identity["module_path"].endswith("/peft/__init__.py"))
        self.assertEqual(identity["distribution_root"], str(root.resolve()))

    def test_peft_preflight_rejects_drift_and_missing_installs(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            module = SimpleNamespace(PeftConfig=object, PeftModel=object,
                                     __file__=str(root / "peft" / "__init__.py"))
            drifted = SimpleNamespace(version="0.22.0", locate_file=lambda _: root)
            with patch.object(classifier_runtime.metadata, "distribution", return_value=drifted), \
                 patch.object(classifier_runtime.importlib, "import_module", return_value=module):
                with self.assertRaisesRegex(RuntimeError, "requires peft==0.21.2"):
                    classifier_runtime.load_peft_dependency()
        with patch.object(classifier_runtime.metadata, "distribution",
                          side_effect=classifier_runtime.metadata.PackageNotFoundError("peft")):
            with self.assertRaisesRegex(RuntimeError, "requirements-local-classifier-adapter.txt"):
                classifier_runtime.load_peft_dependency()


class BatchParityTests(unittest.TestCase):
    class Tensor:
        def __init__(self, values):
            self.values = values

        def to(self, _device):
            return self

        def detach(self):
            return self

        def cpu(self):
            return self

        def __getitem__(self, index):
            return self.__class__(self.values[index])

        def __truediv__(self, scalar):
            return self.__class__([[value / scalar for value in row] for row in self.values])

        def __truediv__(self, scalar):
            return self.__class__([[value / scalar for value in row] for row in self.values])

        def tolist(self):
            return self.values

    class Torch:
        @staticmethod
        def no_grad():
            from contextlib import nullcontext
            return nullcontext()

        @staticmethod
        def softmax(logits, _axis):
            rows = logits.values if logits.values and isinstance(logits.values[0], list) else [logits.values]
            result = []
            for row in rows:
                values = [math.exp(value) for value in row]
                total = sum(values)
                result.append([value / total for value in values])
            return BatchParityTests.Tensor(result)

    def test_nonfinite_active_scores_never_become_a_choice(self):
        def collate(items, _padding):
            return {key: self.Tensor([[one["ids"][0]] for one in items]) for key in
                    ("input_ids", "attention_mask", "slot_idx", "slot_batch", "nopts")}

        rows = [("one", None, "q", {"ids": [11], "slots": [0], "nopts": [2]}),
                ("two", None, "q", {"ids": [22], "slots": [0], "nopts": [2]})]
        for bad in (float("nan"), float("inf"), float("-inf")):
            for batch_only in (False, True):
                def logits(input_ids, *_):
                    score = bad if not batch_only or len(input_ids.values) > 1 else 0.0
                    return self.Tensor([[score, 1.0] for _ in input_ids.values])

                decider = SimpleNamespace(dev="cpu", T=1.0, m=SimpleNamespace(
                    tok=SimpleNamespace(pad_token_id=0), slot_logits=logits))
                with self.subTest(bad=bad, batch_only=batch_only):
                    with self.assertRaisesRegex(RuntimeError, "nonfinite active"):
                        compare_rowwise_and_batch(rows, decider, max_tokens=8,
                                                  collate_fn=collate, torch_module=self.Torch())

    def test_missing_active_score_refuses_instead_of_reporting_partial_choices(self):
        def collate(items, _padding):
            return {key: self.Tensor([[one["ids"][0]] for one in items]) for key in
                    ("input_ids", "attention_mask", "slot_idx", "slot_batch", "nopts")}

        decider = SimpleNamespace(dev="cpu", T=1.0, m=SimpleNamespace(
            tok=SimpleNamespace(pad_token_id=0),
            slot_logits=lambda input_ids, *_: self.Tensor([[1.0] for _ in input_ids.values])))
        rows = [("one", None, "q", {"ids": [11], "slots": [0], "nopts": [2]})]
        with self.assertRaisesRegex(RuntimeError, "active option shape"):
            compare_rowwise_and_batch(rows, decider, collate_fn=collate, torch_module=self.Torch())

    def test_nonfinite_softmax_refuses_even_when_raw_logits_are_finite(self):
        def collate(items, _padding):
            return {key: self.Tensor([[one["ids"][0]] for one in items]) for key in
                    ("input_ids", "attention_mask", "slot_idx", "slot_batch", "nopts")}

        decider = SimpleNamespace(dev="cpu", T=1.0, m=SimpleNamespace(
            tok=SimpleNamespace(pad_token_id=0), slot_logits=lambda *_: self.Tensor([[0.0, 1.0]])))
        rows = [("one", None, "q", {"ids": [11], "slots": [0], "nopts": [2]})]
        with patch.object(self.Torch, "softmax", return_value=self.Tensor([[float("nan"), 0.5]])):
            with self.assertRaisesRegex(RuntimeError, "nonfinite active"):
                compare_rowwise_and_batch(rows, decider, collate_fn=collate, torch_module=self.Torch())

    def test_reports_distribution_delta_and_choice_change_for_batching(self):
        def collate(items, _padding):
            return {key: self.Tensor([[one["ids"][0]] for one in items]) for key in
                    ("input_ids", "attention_mask", "slot_idx", "slot_batch", "nopts")}

        class Decider:
            dev = "cpu"
            T = 1.3
            T = 1.3
            m = SimpleNamespace(tok=SimpleNamespace(pad_token_id=0))

            def __init__(self):
                self.m.slot_logits = self.slot_logits

            @staticmethod
            def slot_logits(input_ids, *_):
                count = len(input_ids.values)
                logits = [0.0, 2.0, float("-inf"), float("-inf")] if count == 1 else [2.0, 0.0, float("-inf"), float("-inf")]
                return BatchParityTests.Tensor([logits for _ in range(count)])

        rows = [("one", None, "q", {"ids": [32000, 1025], "slots": [0], "nopts": [2]}),
                ("two", None, "q", {"ids": [31001, 2049], "slots": [0], "nopts": [2]})]
        results = compare_rowwise_and_batch(rows, Decider(), max_tokens=8,
                                            collate_fn=collate, torch_module=self.Torch())
        self.assertEqual(len(results), 2)
        self.assertTrue(all(row["decision_changed"] for row in results))
        self.assertTrue(all(row["max_absolute_probability_delta"] > 0 for row in results))
        self.assertTrue(all(row["token_ids_identity"].startswith("blake3:") for row in results))
        self.assertEqual(results[0]["token_ids_identity"], token_ids_identity([32000, 1025]))
        self.assertEqual(results[0]["temperature"], 1.3)
        self.assertEqual(results[0]["rowwise_raw_logits"], [0.0, 2.0])
        self.assertEqual(results[0]["batch_raw_logits"], [2.0, 0.0])
        self.assertEqual(len(results[0]["rowwise_raw_logits"]), 2)
        self.assertEqual(len(results[0]["rowwise_probabilities"]), 2)
        self.assertAlmostEqual(results[0]["rowwise_probabilities"][1],
                               math.exp(2.0 / 1.3) / (1 + math.exp(2.0 / 1.3)))

    def test_uses_precomputed_token_identity_without_hashing_after_inference(self):
        inference_started = [False]

        def collate(items, _padding):
            inference_started[0] = True
            return {key: self.Tensor([[one["ids"][0]] for one in items]) for key in
                    ("input_ids", "attention_mask", "slot_idx", "slot_batch", "nopts")}

        class Decider:
            dev = "cpu"
            T = 1.0
            m = SimpleNamespace(tok=SimpleNamespace(pad_token_id=0))

            def __init__(self):
                self.m = SimpleNamespace(tok=SimpleNamespace(pad_token_id=0), slot_logits=self.slot_logits)

            @staticmethod
            def slot_logits(input_ids, *_):
                return BatchParityTests.Tensor([[0.0, 1.0] for _ in input_ids.values])

        rows = [("one", None, "q", {"ids": [11, 22], "slots": [0], "nopts": [2]})]
        identity = token_ids_identity([11, 22])
        with patch("local_classifier_diagnostics.token_ids_identity", side_effect=AssertionError("late hash")):
            result = compare_rowwise_and_batch(
                rows, Decider(), max_tokens=8, collate_fn=collate, torch_module=self.Torch(),
                token_identities_by_request={"one": identity})
        self.assertEqual(result[0]["token_ids_identity"], identity)

        # Compatibility callers without preflight metadata must also finish
        # token custody before the first numerical pass.
        inference_started[0] = False

        def early_identity(_ids):
            self.assertFalse(inference_started[0], "token hashing happened after inference started")
            return identity

        with patch("local_classifier_diagnostics.token_ids_identity", side_effect=early_identity):
            result = compare_rowwise_and_batch(
                rows, Decider(), max_tokens=8, collate_fn=collate, torch_module=self.Torch())
        self.assertEqual(result[0]["token_ids_identity"], identity)

        for captured in ({}, {"one": "blake3:not-a-canonical-digest"}):
            with self.subTest(captured=captured):
                inference_started[0] = False
                with self.assertRaisesRegex(ValueError, "no captured BLAKE3 token identity"):
                    compare_rowwise_and_batch(
                        rows, Decider(), max_tokens=8, collate_fn=collate, torch_module=self.Torch(),
                        token_identities_by_request=captured)
                self.assertFalse(inference_started[0])


if __name__ == "__main__":
    unittest.main()
