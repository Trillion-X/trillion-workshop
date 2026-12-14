"""Paired, read-only test. Pass authorized Files identities on stdin as JSON; no media written."""
import argparse
import json
import resource
import sys
import time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "do-work"))
import maintain_picture_vectors as worker
import numpy as np


def cpu():
    return sum(r.ru_utime+r.ru_stime for r in
               (resource.getrusage(resource.RUSAGE_SELF),resource.getrusage(resource.RUSAGE_CHILDREN)))


def trial(base, rows, readers, encoder):
    vectors = {}
    start, used = time.monotonic(), cpu()
    encoded = 0.
    for row, batch, elapsed, error in worker.decode_batches(base, rows, 2, readers):
        if error:
            raise ValueError(error)
        if batch:
            then = time.monotonic()
            output = worker.validated(encoder([rgb for _,rgb in batch]),len(batch))
            encoded += time.monotonic()-then
            for (t,_), v in zip(batch,output):
                key = (row[0],t)
                if key in vectors:
                    raise ValueError("Repeated timestamp")
                vectors[key] = v
    if len({key[0] for key in vectors}) != len(rows):
        raise ValueError("Missing source")
    return vectors, dict(decoders=readers,frames=len(vectors),seconds=time.monotonic()-start,
                         cpu_seconds=cpu()-used,encode_seconds=encoded)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cap",type=int,required=True)
    parser.add_argument("--device",default="cpu")
    parser.add_argument("--decoders",type=int,choices=range(2,9),default=4)
    args = parser.parse_args()
    ids = json.load(sys.stdin)
    rows = [(i,) for i in ids]
    encoder = worker.builder.open_clip_embedder("ViT-B-32","openai",2,args.device)
    encoder([np.zeros((224,398,3),dtype=np.uint8)])
    with worker.builder.files_stream(str(worker.TOOLS / "live-namespace/do-work/files-stream.mjs"),ids,args.cap) as base:
        reference = None
        for n in [1,args.decoders,args.decoders,1]:
            before = worker.stream_bytes(base)
            vectors, stats = trial(base,rows,n,encoder)
            after = worker.stream_bytes(base)
            if before is not None and after is not None:
                stats["read_bytes"] = after-before
            if reference is None:
                reference = vectors
            if vectors.keys()!=reference.keys():
                raise ValueError("Timestamp mismatch")
            stats["worst_cosine"] = min(float(v @ reference[k]) for k,v in vectors.items())
            print(json.dumps(stats),flush=True)
            if stats["worst_cosine"] < .99999:
                raise ValueError("Embedding drift")
