"""Full source-byte identity shared by the local pose producers and their consumers.

The public estimate_pose.py re-exports this function for existing callers. Keeping
this stdlib-only leaf beside the perception producer also carries it in the existing
standalone perception archive; no model runtime is needed to read a source identity.
"""
import hashlib


def content_digest(path):
    """A digest of every byte of the file: two videos share one only when they are the same bytes."""
    digest = hashlib.blake2b(digest_size=32)
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return "blake2b:" + digest.hexdigest()
