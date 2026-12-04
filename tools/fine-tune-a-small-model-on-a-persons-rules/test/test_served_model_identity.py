"""Exercise the real BLAKE3 response identity owner without loading models or binding ports."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "do-work"))
from served_model_identity import served_model_identity


class ServedIdentityTests(unittest.TestCase):
    def test_same_process_contract_is_stable_and_model_or_source_changes_differ(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "server.py"
            source.write_text("reply = True\n")
            first = served_model_identity("snapshot-one", "model-one", root)
            self.assertRegex(first, r"^blake3:[0-9a-f]{64}$")
            self.assertEqual(first, served_model_identity("snapshot-one", "model-one", root))
            self.assertNotEqual(first, served_model_identity("snapshot-two", "model-one", root))
            self.assertNotEqual(first, served_model_identity("snapshot-one", "model-two", root))
            source.write_text("reply = False\n")
            self.assertNotEqual(first, served_model_identity("snapshot-one", "model-one", root))

    def test_restart_generation_changes_identity_and_broken_hash_owner_refuses(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "server.py").write_text("reply = True\n")
            first = served_model_identity("snapshot", "model", root)
            with patch("served_model_identity.PROCESS_GENERATION", "different-process"):
                self.assertNotEqual(first, served_model_identity("snapshot", "model", root))
            with patch("served_model_identity.subprocess.run", return_value=type("Reply", (), {"stdout": b"not-a-digest"})()):
                with self.assertRaises(RuntimeError):
                    served_model_identity("snapshot", "model", root)

    def test_adapter_config_and_weights_are_content_bound(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "server.py").write_text("reply = True\n")
            config, weights = root / "adapter_config.json", root / "adapter_model.safetensors"
            config.write_text('{"r": 8}')
            weights.write_bytes(b"weights-a")
            artifacts = [config, weights]
            first = served_model_identity("base", "adapted-model", root, artifacts)
            self.assertEqual(first, served_model_identity("base", "adapted-model", root, artifacts))
            weights.write_bytes(b"weights-b")
            self.assertNotEqual(first, served_model_identity("base", "adapted-model", root, artifacts))
            changed_weights = served_model_identity("base", "adapted-model", root, artifacts)
            config.write_text('{"r": 16}')
            self.assertNotEqual(changed_weights, served_model_identity("base", "adapted-model", root, artifacts))


if __name__ == "__main__":
    unittest.main(verbosity=2)
