"""No-model regression tests for the bounded TRAIN-only adapter smoke."""
import copy
import math
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "do-work"))
from train_local_classifier_smoke import (MIN_ROWS, SCHEMA, _finite_gradient_norm,
    attach_trainable_peft, execute_loaded_smoke, load_saved_peft_preserving_interface,
    resolve_snapshot_module_source, validate_gold_mapping, validate_smoke_data)


def fixture(rows=4):
    revision = "a" * 40
    requests = []
    for index in range(rows):
        requests.append({
            "id": f"row-{index}", "split": "train",
            "adapter_input": {"model": "decider", "state": f"state-{index}", "questions": {
                "q": {"type": "choice", "instructions": "Which option fits?", "criteria": ["pass", "fail"]}}},
            "input_token_ids": [1, 2, 3], "gold": {"index": index % 2, "name": ("pass", "fail")[index % 2]},
        })
    return {"schema": SCHEMA, "model_path": f"/models/{revision}", "base_revision": revision,
            "model_name": "decider", "requests": requests,
            "optimizer": {"max_steps": 8, "learning_rate": 5e-6, "weight_decay": 0.0,
                          "gradient_clip_norm": 1.0},
            "lora": {"rank": 8, "alpha": 16, "dropout": 0.05,
                     "target_modules": ["q_proj", "k_proj"]}}


class SmokeDataTests(unittest.TestCase):
    def test_accepts_bounded_train_only_data_and_preserves_row_order(self):
        data = fixture()
        self.assertIs(validate_smoke_data(data), data)
        self.assertEqual([row["id"] for row in data["requests"]], ["row-0", "row-1", "row-2", "row-3"])

    def test_rejects_eval_rows_and_existing_adapter(self):
        data = fixture()
        data["requests"][0]["split"] = "eval"
        with self.assertRaisesRegex(ValueError, "split=train"):
            validate_smoke_data(data)
        data = fixture()
        data["adapter_path"] = "/old/adapter"
        with self.assertRaisesRegex(ValueError, "fresh base"):
            validate_smoke_data(data)

    def test_rejects_gold_embedded_in_model_wire(self):
        data = fixture()
        data["requests"][0]["adapter_input"]["questions"]["q"]["gold"] = "pass"
        with self.assertRaisesRegex(ValueError, "offwire gold"):
            validate_smoke_data(data)

    def test_rejects_row_count_and_captured_token_overflow(self):
        for count in (MIN_ROWS - 1, 9):
            with self.subTest(count=count), self.assertRaisesRegex(ValueError, "4 to 8 TRAIN rows"):
                validate_smoke_data(fixture(count))
        data = fixture()
        data["requests"][0]["input_token_ids"] = [1] * 4097
        with self.assertRaisesRegex(ValueError, "1 to 4096"):
            validate_smoke_data(data)

    def test_rejects_nonfinite_and_out_of_range_optimizer_values(self):
        for key, value in (("learning_rate", math.nan), ("weight_decay", math.inf),
                           ("gradient_clip_norm", 0), ("max_steps", 129)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                data = fixture()
                data["optimizer"][key] = value
                validate_smoke_data(data)

    def test_rejects_gold_name_index_mismatch_against_effective_option_order(self):
        row = fixture()["requests"][0]
        rendered = {"q": {"names": ["fail", "pass"]}}
        with self.assertRaisesRegex(ValueError, "do not match"):
            validate_gold_mapping(row, rendered, "q")
        row = copy.deepcopy(row)
        row["gold"] = {"index": 1, "name": "pass"}
        self.assertEqual(validate_gold_mapping(row, rendered, "q"), 1)

    def test_gradient_telemetry_fails_closed_on_missing_or_nonfinite_gradient(self):
        class Norm:
            def __init__(self, value):
                self.value = value
            def norm(self, _order):
                return self
            def detach(self):
                return self
            def cpu(self):
                return self
            def __float__(self):
                return self.value

        class FakeTorch:
            @staticmethod
            def stack(values):
                return Norm(sum(value.value ** 2 for value in values) ** 0.5)

        parameter = SimpleNamespace(grad=SimpleNamespace(detach=lambda: SimpleNamespace(
            float=lambda: Norm(3.0))))
        self.assertEqual(_finite_gradient_norm([parameter], FakeTorch), 3.0)
        with self.assertRaisesRegex(RuntimeError, "no trainable LoRA gradients"):
            _finite_gradient_norm([SimpleNamespace(grad=None)], FakeTorch)
        bad = SimpleNamespace(grad=SimpleNamespace(detach=lambda: SimpleNamespace(
            float=lambda: Norm(float("nan")))))
        with self.assertRaisesRegex(RuntimeError, "nonfinite"):
            _finite_gradient_norm([bad], FakeTorch)

    def test_peft_training_and_reload_preserve_decider_model_and_lm_head_contract(self):
        class CausalLM:
            def __init__(self):
                self.model = object()
                self.lm_head = object()
            def eval(self):
                return self

        causal = CausalLM()
        decider = SimpleNamespace(m=SimpleNamespace(lm=causal))

        class TrainWrapper:
            def __init__(self, base):
                self.base = base
            def save_pretrained(self, _path):
                pass
            def unload(self):
                return self.base

        training_wrapper = attach_trainable_peft(decider, object(),
                                                  lambda base, _config: TrainWrapper(base))
        self.assertIs(decider.m.lm, causal)
        self.assertTrue(hasattr(decider.m.lm, "model"))
        self.assertTrue(hasattr(decider.m.lm, "lm_head"))

        class Reloaded:
            @staticmethod
            def from_pretrained(base, _path, **kwargs):
                self.assertIs(base, causal)
                self.assertFalse(kwargs["is_trainable"])
                return object()

        loaded = load_saved_peft_preserving_interface(decider, training_wrapper, "/adapter", Reloaded)
        self.assertIs(decider.m.lm, causal)
        self.assertTrue(hasattr(decider.m.lm, "model"))
        self.assertTrue(hasattr(decider.m.lm, "lm_head"))
        self.assertIsNot(decider.m.lm, loaded)

    def test_cli_execution_seam_passes_captured_data_and_runtime_identities(self):
        import train_local_classifier_smoke as smoke
        data, decider, torch = fixture(), object(), object()
        sentinel = {"rows": 8}
        called = {}
        def fake_run(actual_data, **kwargs):
            called["data"] = actual_data
            called.update(kwargs)
            return sentinel
        original = smoke.run_smoke
        try:
            smoke.run_smoke = fake_run
            result = execute_loaded_smoke(data, decider=decider, torch=torch,
                peft_config_type=object(), get_peft_model=object(), collate=object(),
                peft_model_type=object(),
                output_dir="/private/out", input_identity="blake3:" + "a" * 64,
                runtime_sources={"source": "identity"})
        finally:
            smoke.run_smoke = original
        self.assertIs(result, sentinel)
        self.assertIs(called["data"], data)
        self.assertIs(called["decider"], decider)
        self.assertIs(called["torch"], torch)
        self.assertEqual(called["input_identity"], "blake3:" + "a" * 64)
        self.assertEqual(called["runtime_sources"], {"source": "identity"})
        self.assertTrue(called["output_precreated"])

    def test_snapshot_source_identity_accepts_exact_hf_blob_alias_but_rejects_other_target(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            snapshot = root / "snapshots" / ("a" * 40)
            (snapshot / "decider").mkdir(parents=True)
            blob = root / "blobs" / "infer-source.py"
            blob.parent.mkdir()
            blob.write_text("pinned source")
            selected = snapshot / "decider" / "infer.py"
            selected.symlink_to(blob)
            record = resolve_snapshot_module_source(snapshot, "decider.infer", selected)
            self.assertEqual(record["selected_snapshot_path"], str(snapshot.resolve() / "decider" / "infer.py"))
            self.assertEqual(record["resolved_source_path"], str(blob.resolve()))
            other_blob = root / "blobs" / "other-infer.py"
            other_blob.write_text("different source")
            with self.assertRaisesRegex(RuntimeError, "selected pinned snapshot"):
                resolve_snapshot_module_source(snapshot, "decider.infer", other_blob)


if __name__ == "__main__":
    unittest.main()
