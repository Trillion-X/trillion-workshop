"""Synthetic CPU-only checks for the read-only checkpoint inspector."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "do-work"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import inspect_local_classifier_checkpoint as inspector
from local_classifier_training_core import _atomic_checkpoint, training_order_indices
from test_train_local_classifier_fit import fixture


class CheckpointInspectorTests(unittest.TestCase):
    def setUp(self):
        try:
            import torch
        except ImportError:
            self.skipTest("installed Python has no torch")
        self.torch = torch
        # The production reader deliberately rejects any path containing symlink aliases;
        # keep the synthetic fixture under the resolved checkout instead of /tmp on macOS.
        self.temp = tempfile.TemporaryDirectory(dir=Path(tempfile.gettempdir()).resolve())  # the checkpoint reader refuses a symlinked path; macOS /var is one
        self.root = Path(self.temp.name)
        self.root.chmod(0o700)
        self.data = fixture(2)
        self.raw = json.dumps(self.data).encode()
        self.data_path = self.root / "data.json"
        self.data_path.write_bytes(self.raw)
        self.data_path.chmod(0o600)
        self.checkpoint = self.root / "fit-checkpoint.pt"
        self.sources = {"synthetic.py": {"path": "/synthetic.py", "identity": "blake3:source"}}
        self.identity = {"input_identity": "blake3:input", "runtime_sources": self.sources,
            "base_revision": self.data["base_revision"], "row_order": self.data["row_order"],
            "seed": self.data["seed"], "device": "mps", "optimizer": self.data["optimizer"],
            "lora": self.data["lora"], "row_ids": [r["id"] for r in self.data["requests"]],
            "order": training_order_indices(2, 16, "round_robin", self.data["seed"])}
        self.value = {"schema": "local-classifier-fit-checkpoint-v1", "identity": self.identity,
            "cursor": 1, "parameters": [self.torch.tensor([1.0, 2.0])],
            "initial_params": [self.torch.tensor([0.0, 0.0])],
            "initial_rows": [{"row_id": r["id"], "gold_index": 0, "logits": [0.0, 0.0],
                              "mean_cross_entropy": 0.693} for r in self.data["requests"]],
            "optimizer": {"state": {0: {"step": self.torch.tensor(1.),
                "exp_avg": self.torch.zeros(2), "exp_avg_sq": self.torch.zeros(2)}},
                "param_groups": [{"params": [0], "lr": 0.001, "weight_decay": 0.0,
                                  "betas": (0.9, 0.999), "eps": 1e-8,
                                  "amsgrad": False, "maximize": False}]},
            "rng": {"cpu": self.torch.get_rng_state(), "mps": self.torch.tensor([1], dtype=self.torch.uint8)},
            "telemetry": [{"step": 1, "epoch": 1, "epoch_position": 0, "row_index": 0,
                "row_id": self.data["requests"][0]["id"], "cross_entropy": 0.5,
                "gold_logit_before_step": 0.1, "argmax_before_step": 0,
                "pre_clip_gradient_norm": 0.2, "post_clip_gradient_norm": 0.2}]}

    def tearDown(self):
        self.temp.cleanup()

    def run_inspector(self):
        with patch.object(inspector, "read_fit_data", return_value=(self.data, self.raw)), \
             patch.object(inspector, "runtime_source_identities", return_value=self.sources), \
             patch.object(inspector, "blake3_bytes", side_effect=["blake3:input", "blake3:checkpoint"]):
            return inspector.inspect(self.torch, self.data_path, self.checkpoint)

    def write_checkpoint(self):
        _atomic_checkpoint(self.torch, self.checkpoint, self.value)

    def test_valid_checkpoint_returns_bounded_metadata_and_no_weights(self):
        self.write_checkpoint()
        report = self.run_inspector()
        self.assertEqual(report["state"], "verified")
        self.assertEqual(report["cursor"], 1)
        self.assertEqual(report["trainable_parameter_count"], 2)
        self.assertTrue(report["mps_rng_present"])
        self.assertFalse(report["base_model_weights_loaded"])
        self.assertFalse(report["training_resumed"])

    def test_rejects_data_identity_or_corrupted_telemetry(self):
        self.write_checkpoint()
        self.identity["input_identity"] = "blake3:wrong"
        self.checkpoint.unlink()
        self.write_checkpoint()
        with patch.object(inspector, "read_fit_data", return_value=(self.data, self.raw)), \
             patch.object(inspector, "runtime_source_identities", return_value=self.sources), \
             patch.object(inspector, "blake3_bytes", return_value="blake3:input"), \
             self.assertRaisesRegex(ValueError, "identity mismatch"):
            inspector.inspect(self.torch, self.data_path, self.checkpoint)

    def test_rejects_perturbed_optimizer_group(self):
        self.value["optimizer"]["param_groups"][0]["lr"] = 0.0005
        self.write_checkpoint()
        with patch.object(inspector, "read_fit_data", return_value=(self.data, self.raw)), \
             patch.object(inspector, "runtime_source_identities", return_value=self.sources), \
             patch.object(inspector, "blake3_bytes", return_value="blake3:input"), \
             self.assertRaisesRegex(ValueError, "optimizer parameter group"):
            inspector.inspect(self.torch, self.data_path, self.checkpoint)
        self.value["optimizer"]["param_groups"][0]["lr"] = 0.001

    def test_rejects_corrupted_telemetry_prefix(self):
        self.identity["input_identity"] = "blake3:input"
        self.write_checkpoint()
        self.value["telemetry"][0]["row_id"] = "wrong"
        self.checkpoint.unlink()
        self.write_checkpoint()
        with patch.object(inspector, "read_fit_data", return_value=(self.data, self.raw)), \
             patch.object(inspector, "runtime_source_identities", return_value=self.sources), \
             patch.object(inspector, "blake3_bytes", return_value="blake3:input"), \
             self.assertRaisesRegex(ValueError, "telemetry"):
            inspector.inspect(self.torch, self.data_path, self.checkpoint)


if __name__ == "__main__":
    unittest.main()
