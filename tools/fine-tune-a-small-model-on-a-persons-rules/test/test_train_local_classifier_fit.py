"""No-network fit-schema and synthetic-CPU checks for the generic trainer."""
import copy
import math
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "do-work"))
from train_local_classifier_fit import SCHEMA, validate_fit_data
from local_classifier_training_core import (_read_checkpoint, run_classifier_adapter_fit,
                                            training_order_indices)


def fixture(rows=4):
    revision = "b" * 40
    requests = []
    for number in range(rows):
        requests.append({"id": f"fit-{number}", "split": "train",
            "adapter_input": {"model": "synthetic", "state": f"state-{number}", "questions": {
                "q": {"type": "choice", "instructions": "Which is right?", "criteria": ["pass", "fail"]}}},
            "input_token_ids": [1, 2, 3], "gold": {"index": 0, "name": "pass"}})
    return {"schema": SCHEMA, "dataset_role": "train-only", "model_path": f"/models/{revision}",
            "base_revision": revision, "model_name": "synthetic", "seed": 20261027,
            "row_order": "round_robin", "requests": requests,
            "optimizer": {"max_steps": 16, "learning_rate": 0.001, "weight_decay": 0.0,
                          "gradient_clip_norm": 1.0, "learning_rate_schedule": "constant"},
            "lora": {"rank": 1, "alpha": 2, "dropout": 0.0, "target_modules": ["q_proj"]}}


class FitValidationTests(unittest.TestCase):
    def test_accepts_explicit_train_only_role_and_bounded_maximum_shape(self):
        data = fixture(256)
        data["optimizer"]["max_steps"] = 4096
        self.assertIs(validate_fit_data(data), data)

    def test_rejects_wrong_dataset_role_and_eval_row(self):
        data = fixture()
        data["dataset_role"] = "eval"
        with self.assertRaisesRegex(ValueError, "dataset_role"):
            validate_fit_data(data)
        data = fixture()
        data["requests"][1]["split"] = "eval"
        with self.assertRaisesRegex(ValueError, "split=train"):
            validate_fit_data(data)

    def test_rejects_row_step_and_token_bounds(self):
        data = fixture(257)
        with self.assertRaisesRegex(ValueError, "1 to 256"):
            validate_fit_data(data)
        data = fixture()
        data["optimizer"]["max_steps"] = 4097
        with self.assertRaisesRegex(ValueError, "1 to 4096"):
            validate_fit_data(data)
        data = fixture()
        data["requests"][0]["input_token_ids"] = [1] * 4097
        with self.assertRaisesRegex(ValueError, "1 to 4096 captured"):
            validate_fit_data(data)

    def test_rejects_offwire_gold_mismatch_and_wire_label(self):
        data = fixture()
        data["requests"][0]["gold"] = {"index": 1, "name": "pass"}
        with self.assertRaisesRegex(ValueError, "bind exactly"):
            validate_fit_data(data)
        data = fixture()
        data["requests"][0]["adapter_input"]["questions"]["q"]["label"] = "pass"
        with self.assertRaisesRegex(ValueError, "no gold/label"):
            validate_fit_data(data)

    def test_rejects_nonfinite_config_and_nonconstant_schedule(self):
        for path, value in (("learning_rate", math.nan), ("weight_decay", math.inf),
                            ("gradient_clip_norm", 0), ("learning_rate_schedule", "linear")):
            with self.subTest(path=path), self.assertRaises(ValueError):
                data = fixture()
                data["optimizer"][path] = value
                validate_fit_data(data)

    def test_seeded_epoch_shuffle_covers_rows_and_is_reproducible(self):
        order = training_order_indices(8, 24, "shuffle-each-epoch", 20261027)
        again = training_order_indices(8, 24, "shuffle-each-epoch", 20261027)
        self.assertEqual(order, again)
        epochs = [[index for epoch_number, _, index in order if epoch_number == epoch]
                  for epoch in (1, 2, 3)]
        self.assertTrue(all(sorted(epoch) == list(range(8)) for epoch in epochs))
        self.assertNotEqual(epochs[0], epochs[1])
        rr = training_order_indices(8, 10, "round_robin", 20261027)
        self.assertEqual([index for _, _, index in rr], [0, 1, 2, 3, 4, 5, 6, 7, 0, 1])

    def test_shared_optimizer_core_learns_on_synthetic_cpu_and_reloads_every_row(self):
        try:
            import torch
        except ImportError:
            self.skipTest("installed local Python has no torch; no installation requested")

        class ToyCausalLM(torch.nn.Module):
            def __init__(self):
                super().__init__()
                self.model = torch.nn.Identity()
                self.lm_head = torch.nn.Linear(1, 2, bias=False)
                torch.nn.init.zeros_(self.lm_head.weight)

        class ModelOwner:
            def __init__(self, fail_at=None):
                self.lm = ToyCausalLM()
                self.tok = SimpleNamespace(pad_token_id=0)
                self.calls = 0
                self.fail_at = fail_at

            def slot_logits(self, input_ids, attention_mask, slot_idx, slot_batch, nopts):
                self.calls += 1
                if self.fail_at == self.calls:
                    raise RuntimeError("synthetic interruption")
                feature = input_ids[:, 0].float()
                feature = torch.nn.functional.dropout(feature, p=0.25, training=self.lm.training)
                value = self.lm.adapter * feature
                return torch.stack((value, -value), dim=-1)

        class Decider:
            def __init__(self, fail_at=None):
                self.m = ModelOwner(fail_at)
                self.dev = "cpu"

        class TrainWrapper:
            def __init__(self, base):
                self.base = base
            def parameters(self):
                return [self.base.adapter]
            def train(self, mode=True):
                self.base.train(mode)
                return self
            def eval(self):
                self.base.eval()
                return self
            def save_pretrained(self, path):
                root = Path(path)
                root.mkdir()
                (root / "adapter.json").write_text(str(float(self.base.adapter.detach())))
            def unload(self):
                delattr(self.base, "adapter")
                return self.base

        def get_trainable(base, config):
            self.assertEqual(config["r"], 1)
            base.register_parameter("adapter", torch.nn.Parameter(torch.tensor(0.0)))
            return TrainWrapper(base)

        class FakePeftModel:
            @staticmethod
            def from_pretrained(base, path, **kwargs):
                self.assertFalse(kwargs["is_trainable"])
                value = float((Path(path) / "adapter.json").read_text())
                base.register_parameter("adapter", torch.nn.Parameter(torch.tensor(value)))
                return TrainWrapper(base)

        def planner(state, questions, _decider):
            del state
            return {"q": {"names": ["pass", "fail"]}}, [("q", None, None, 1)], [
                {"ids": [1, 2, 3], "nopts": [2], "feature": 1}]

        def collate(items, _pad):
            return {"input_ids": torch.tensor([[item["feature"], 2, 3] for item in items]),
                    "attention_mask": torch.ones((len(items), 3), dtype=torch.long),
                    "slot_idx": torch.tensor([0] * len(items)), "slot_batch": torch.tensor(list(range(len(items)))),
                    "nopts": torch.tensor([2] * len(items))}

        data = fixture()
        data["row_order"] = "shuffle-each-epoch"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            def run(output, decider, resume=None, identity="blake3:" + "c" * 64,
                    order="shuffle-each-epoch", sources=None):
                return run_classifier_adapter_fit(data, decider=decider, torch=torch,
                    lora_config_type=lambda **kwargs: kwargs, get_peft_model=get_trainable,
                    peft_model_type=FakePeftModel, collate=collate, output_dir=output,
                    input_identity=identity, runtime_sources=sources or {"toy": "fixture"},
                    run_kind="test", scope="synthetic CPU optimizer test", row_order=order,
                    seed=20261027, report_filename="result.json", planner=planner,
                    checkpoint_path=output / "checkpoint.pt", resume_checkpoint=resume,
                    checkpoint_interval=3)

            result = run(root / "out", Decider())
            self.assertEqual(result["state"], "complete")
            self.assertEqual(result["changed_trainable_tensor_count"], 1)
            self.assertEqual(len(result["reloaded_rows"]), 4)
            self.assertLess(result["final_train_rows"][0]["mean_cross_entropy"],
                            result["initial_train_rows"][0]["mean_cross_entropy"])
            expected_order = training_order_indices(4, 16, "shuffle-each-epoch", 20261027)
            self.assertEqual([event["row_id"] for event in result["steps_telemetry"][:4]],
                [data["requests"][entry[2]]["id"] for entry in expected_order[:4]])

            # Stop on the sixth training forward; the fourth update is the durable epoch boundary.
            interrupted = Decider(fail_at=10)  # four initial-row calls, then six training calls
            with self.assertRaisesRegex(RuntimeError, "synthetic interruption"):
                run(root / "interrupted", interrupted)
            checkpoint = root / "interrupted" / "checkpoint.pt"
            self.assertTrue(checkpoint.is_file())
            self.assertEqual(_read_checkpoint(torch, checkpoint)["cursor"], 4)  # epoch boundary
            resumed = run(root / "resumed", Decider(), resume=checkpoint)
            self.assertEqual(resumed["steps_telemetry"], result["steps_telemetry"])
            self.assertEqual(resumed["initial_train_rows"], result["initial_train_rows"])
            self.assertEqual(resumed["final_train_rows"], result["final_train_rows"])
            finalized = run(root / "finalized", Decider(), resume=root / "out" / "checkpoint.pt")
            self.assertEqual(finalized["resumed_from_step"], 16)
            self.assertEqual(finalized["steps_telemetry"], result["steps_telemetry"])
            self.assertEqual(finalized["final_train_rows"], result["final_train_rows"])

            different_precision = Decider()
            different_precision.m.lm.double()
            with self.assertRaisesRegex(ValueError, "identity mismatch"):
                run(root / "bad-base-precision", different_precision, resume=checkpoint)

            expected_runtime = {
                "device": "cpu",
                "base_parameters": {"dtype_counts": {"torch.float32": 1}, "device_counts": {"cpu": 1}},
                "trainable_parameters": {"dtype_counts": {"torch.float32": 1}, "device_counts": {"cpu": 1}},
            }
            self.assertEqual(result["training_runtime"], expected_runtime)
            self.assertEqual(_read_checkpoint(torch, checkpoint)["identity"]["training_runtime"],
                             expected_runtime)
            import json
            persisted = json.loads((root / "out" / "result.json").read_text())
            failed = json.loads((root / "interrupted" / "result.json").read_text())
            self.assertEqual(persisted["training_runtime"], expected_runtime)
            self.assertEqual(failed["training_runtime"], expected_runtime)

            # DATA identity and deterministic row order mismatches fail closed.
            with self.assertRaisesRegex(ValueError, "identity mismatch"):
                run(root / "bad-identity", Decider(), resume=checkpoint, identity="blake3:" + "d" * 64)
            with self.assertRaisesRegex(ValueError, "identity mismatch"):
                run(root / "bad-order", Decider(), resume=checkpoint, order="round_robin")
            with self.assertRaisesRegex(ValueError, "identity mismatch"):
                run(root / "bad-source", Decider(), resume=checkpoint, sources={"toy": "changed"})

            saved_state = torch.load(checkpoint, map_location="cpu", weights_only=True)
            for label, mutate, expected in (
                ("schema", lambda value: value.update(schema="unknown"), "unsupported or incomplete"),
                ("trace", lambda value: value.update(telemetry=value["telemetry"][:-1]), "telemetry"),
                ("tensor", lambda value: value["parameters"].__setitem__(0, torch.zeros((2, 2))), "shape/dtype"),
            ):
                altered = root / f"{label}.pt"
                forged = copy.deepcopy(saved_state)
                mutate(forged)
                torch.save(forged, altered)
                altered.chmod(0o600)
                with self.subTest(label=label), self.assertRaisesRegex(ValueError, expected):
                    run(root / f"bad-{label}", Decider(), resume=altered)

            corrupt = root / "corrupt.pt"
            corrupt.write_bytes(b"not a torch checkpoint")
            corrupt.chmod(0o600)
            with self.assertRaisesRegex(ValueError, "corrupt"):
                _read_checkpoint(torch, corrupt)
            linked = root / "linked.pt"
            linked.symlink_to(checkpoint)
            with self.assertRaisesRegex(ValueError, "symlink aliases"):
                _read_checkpoint(torch, linked)

            unsupported = Decider()
            unsupported.dev = "cuda"
            with self.assertRaisesRegex(ValueError, "supports CPU and MPS RNG state only"):
                run(root / "unsupported-device", unsupported)
            self.assertEqual(unsupported.m.calls, 0)


if __name__ == "__main__":
    unittest.main()
