"""Hand a GPU allocator's cached blocks back after a model server's pass.

tools/fine-tune-a-small-model-on-a-persons-rules/do-work/hand_back_gpu_memory.py

Why every local model server calls this
    PyTorch keeps each freed GPU block for reuse, keyed by its size. A judge
    server sees a different text length on almost every request, so almost
    nothing is reused and the cache only grows. On Apple's GPU that cache is
    the computer's own memory: on 2026-10-06 the :8099 judge held 35 GB for a
    5 GB model, the rest went to swap (43 GB), and swap filled the disk to
    148 MB free twice.

Invariants
    - Works for whichever backend the device names (cuda, mps); a backend with
      no cache to release (cpu) is a no-op.
    - Called after a request's passes, never inside one, so a pass's own
      buffers are still reused within it.
"""

import torch


def hand_back_gpu_memory(device):
    """Release the cached blocks of the backend that `device` names."""
    release = getattr(getattr(torch, torch.device(device).type, None), "empty_cache", None)
    if release is not None:
        release()
