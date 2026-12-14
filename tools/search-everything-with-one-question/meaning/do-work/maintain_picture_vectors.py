"""Maintain one account's visual vectors. One process per account and recipe, one transaction per recording.
Run from the installed search kit. Names of held connections and the expected database come from the caller.
"""
import argparse
import contextlib
import json
import math
import sys
import time
from pathlib import Path

import numpy as np
import make_picture_vector_set as builder

TOOLS = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(TOOLS / "run-sql-in-my-database" / "do-work"))

KIND = "picture-meaning"
FORMATS = ("image/jpeg", "image/png", "image/webp", "image/avif", "image/gif",
           "video/mp4", "video/quicktime", "video/webm", "video/x-matroska")
READ = """select f.id,f.byte_length,f.media_type,f.changed from ns_file f
where f.scope='@namespace/files' and f.media_type=any(%s) and f.byte_length>0
and f.byte_length<=%s and (f.changed,f.id)>(%s,%s)
and not exists (select 1 from media_index_vectors v where v.identity=f.id
 and v.result_kind=%s and v.version=%s)
order by f.changed,f.id limit %s"""


def validated(values, count, width=None):
    a = np.asarray(values, dtype=np.float32)
    if a.ndim != 2 or len(a) != count or not count or not a.shape[1] or (width and a.shape[1] != width):
        raise ValueError("Incompatible vector dimensions")
    norms = np.linalg.norm(a, axis=1, keepdims=True)
    if not np.isfinite(norms).all() or (norms <= 0).any():
        raise ValueError("Invalid embedding")
    return a / norms


def store(cur, item, version, times, vectors):
    from psycopg2.extras import execute_values
    identity, size = item[:2]
    if len(times) != len(vectors) or not times or any(not math.isfinite(t) or t < 0 for t in times):
        raise ValueError("Invalid frame time or count")
    if any(a >= b for a, b in zip(times, times[1:])):
        raise ValueError("Frame times must increase")
    cur.execute("select 1 from ns_file where scope='@namespace/files' and id=%s and byte_length=%s for key share",
                (identity, size))
    if not cur.fetchone():
        raise ValueError("Source changed")
    execute_values(cur, """insert into media_index_vectors
        (identity,result_kind,version,at_seconds,part,vec,kept_at) values %s on conflict do nothing""",
        [(identity, KIND, version, t, 0, json.dumps(v.tolist(), allow_nan=False)) for t, v in zip(times, vectors)],
        template="(%s,%s,%s,%s,%s,%s::vector,now())", page_size=64)
    cur.execute("""select at_seconds,dims from media_index_vectors where identity=%s and result_kind=%s
                  and version=%s and part=0 order by at_seconds""", (identity, KIND, version))
    actual = cur.fetchall()
    if len(actual) != len(times) or any(d != vectors.shape[1] or abs(t-u) > .002 for (t,d),u in zip(actual,times)):
        raise ValueError("Stored times or dimensions differ")


def import_set(folder, version, recipe, every, width):
    spec = json.loads((folder / "recipe.json").read_text())
    if spec["source"] != "Files" or spec["model"] != recipe or spec["every_seconds"] != every or spec["lut"]:
        raise ValueError("Incompatible input set")
    rows = [json.loads(line) for line in (folder / "frames.jsonl").read_text().splitlines()]
    matrix = np.load(folder / "frames.npy", mmap_mode="r")
    if len(matrix) != len(rows) or len(rows) != json.loads((folder / "vector-set.json").read_text())["frames"]:
        raise ValueError("Unfinished set")
    offsets = {}
    for i, row in enumerate(rows):
        offsets.setdefault(row["path"], []).append(i)
    if sorted(offsets) != sorted(json.loads((folder / "done.json").read_text())):
        raise ValueError("Incomplete identities")
    for identity, indices in offsets.items():
        yield identity, [rows[i]["t"] for i in indices], validated(matrix[indices], len(indices), width)


def run(args):
    from sql_here import connect
    recipe = f"open_clip {args.model} {args.weights}"
    version = f"{recipe}, every {args.every:g} s"
    if args.every <= 0 or not math.isfinite(args.every) or min(args.count,args.cap,args.width,args.max_errors) <= 0:
        raise ValueError("Positive limits required")
    with contextlib.closing(connect(args.connection)) as conn, conn.cursor() as cur:
        cur.execute("select current_database()")
        if cur.fetchone()[0] != args.database:
            raise ValueError("Wrong Files account")
        lock = KIND + version + args.medium
        cur.execute("select pg_try_advisory_lock(hashtextextended(%s,0))", (lock,))
        if not cur.fetchone()[0]:
            return {"busy": True}
        try:
            if args.import_set:
                manifest = {x["identity"]: x["bytes"] for x in json.load(sys.stdin)}
                count = 0
                for identity, times, vecs in import_set(args.import_set, version, recipe, args.every, args.width):
                    store(cur, (identity, manifest[identity]), version, times, vecs)
                    count += len(times)
                conn.commit()
                return {"verified_frames": count}
            return process(args, conn, cur, version)
        finally:
            conn.rollback()
            cur.execute("select pg_advisory_unlock(hashtextextended(%s,0))", (lock,))
            conn.commit()


def read_image(base, row):
    """Read bounded image bytes from the account stream. Never follow redirects or persist originals."""
    import http.client
    import io
    from urllib.parse import urlsplit
    from PIL import Image, ImageOps
    endpoint = urlsplit(base)
    if endpoint.hostname != "127.0.0.1" or endpoint.scheme != "http":
        raise ValueError("Expected local Files stream")
    if row[1] > 32 * 1024**2:
        raise ValueError("Use the large-image decoder")
    with contextlib.closing(http.client.HTTPConnection(endpoint.hostname, endpoint.port, timeout=90)) as client:
        client.request("GET", endpoint.path + row[0], headers={"Range":f"bytes=0-{row[1]-1}"})
        response = client.getresponse()
        if response.status != 206:
            raise ValueError(f"Files range failed ({response.status})")
        data = response.read(row[1]+1)
    from made_from import identity_of_bytes
    if len(data) != row[1] or identity_of_bytes(data) != row[0]:
        raise ValueError("Wrong image content")
    with Image.open(io.BytesIO(data)) as image:
        if image.width * image.height > 64000000:
            raise ValueError("Image too large for in-memory decoding")
        image.draft("RGB", (512,512))
        image.thumbnail((768,768))
        return np.asarray(ImageOps.exif_transpose(image).convert("RGB"))


def batch_images(base, rows, embed, args, conn, cur, version):
    from concurrent.futures import ThreadPoolExecutor
    from psycopg2.extras import execute_values
    pending, images, failed = [], [], []
    with ThreadPoolExecutor(max_workers=args.readers) as pool:
        futures = [pool.submit(read_image, base, row) for row in rows]
        for item, future in zip(rows, futures):
            try:
                images.append(future.result())
                pending.append(item)
            except Exception as error:
                failed.append(item[0])
                print(json.dumps({"failed":item[0],"reason":str(error)[:90]}), flush=True)
    if pending:
        vectors = validated(embed(images), len(images), args.width)
        # Match the original and verify the entire batch before exposing any vectors.
        execute_values(cur, """insert into media_index_vectors
            (identity,result_kind,version,at_seconds,part,vec,kept_at)
            select d.id,d.kind,d.version,0,0,d.vec::vector,now() from (values %s) d(id,size,kind,version,vec)
            join ns_file f on f.id=d.id and f.byte_length=d.size and f.scope='@namespace/files'
            on conflict do nothing""",
            [(r[0],r[1],KIND,version,json.dumps(v.tolist(),allow_nan=False)) for r,v in zip(pending,vectors)])
        cur.execute("""select count(*) from media_index_vectors where identity=any(%s) and
                    result_kind=%s and version=%s and at_seconds=0 and part=0 and dims=%s""",
                    ([r[0] for r in pending],KIND,version,args.width))
        if cur.fetchone()[0] != len(pending):
            conn.rollback()
            raise ValueError("Incomplete image batch")
        conn.commit()
    return len(pending),len(failed)


def process(args, conn, cur, version):
    after = (-1, "")
    embed = None
    total = failures = consecutive = 0
    formats = [f for f in FORMATS if f.startswith(args.medium)]
    while True:
        cur.execute(READ, (formats, args.cap, *after, KIND, version, args.count))
        rows = cur.fetchall()
        conn.commit()
        if not rows:
            break
        selected = []
        used = 0
        for row in rows:
            if used + row[1] > args.cap:
                break
            selected.append(row)
            used += row[1]
        if not selected:
            break
        after = (selected[-1][3], selected[-1][0])
        if args.preview:
            return {"selected":len(selected),"bytes":used,"version":version}
        if embed is None:
            embed = builder.open_clip_embedder(args.model, args.weights, args.threads, args.device)
        start = time.monotonic()
        with builder.files_stream(str(TOOLS / "live-namespace/do-work/files-stream.mjs"),
                                  [x[0] for x in selected], args.cap) as base:
            stills = [r for r in selected if r[2].startswith("image/") and r[2] != "image/gif" and r[1] <= 32 * 1024**2]
            for start_at in range(0, len(stills), builder.BATCH):
                n, errors = batch_images(base, stills[start_at:start_at+builder.BATCH], embed, args, conn, cur, version)
                total += n
                failures += errors
                consecutive = 0 if n else consecutive + errors
                if consecutive >= args.max_errors:
                    raise RuntimeError("Image failure limit reached")
            for row in selected:
                if row in stills:
                    continue
                try:
                    times, images, parts = [], [], []
                    def flush():
                        if images:
                            parts.append(validated(embed(images), len(images), args.width))
                            images.clear()
                    for t, rgb in builder.frames(base + row[0] + f"?min_height={builder.H}", args.every):
                        times.append(round(t, 3))
                        images.append(rgb)
                        if len(images) == builder.BATCH:
                            flush()
                    flush()
                    store(cur, row, version, times, np.concatenate(parts))
                    conn.commit()
                    total += 1
                    consecutive = 0
                except Exception as error:
                    conn.rollback()
                    failures += 1
                    consecutive += 1
                    print(json.dumps({"failed":row[0],"reason":type(error).__name__}), flush=True)
                    if consecutive >= args.max_errors:
                        raise RuntimeError("Failure limit reached. Resume after checking the reader and encoder.") from error
        print(json.dumps({"completed":total,"failed":failures,"seconds":round(time.monotonic()-start,2)}), flush=True)
        if not args.drain:
            break
    return {"completed":total,"failed":failures,"version":version}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--connection", required=True)
    ap.add_argument("--database", required=True)
    ap.add_argument("--medium", choices=["video","image"], required=True)
    ap.add_argument("--import-set", type=Path)
    ap.add_argument("--model", default="ViT-B-32")
    ap.add_argument("--weights", default="openai")
    ap.add_argument("--every", type=float, default=2)
    ap.add_argument("--width", type=int, default=512)
    ap.add_argument("--threads", type=int, default=2)
    ap.add_argument("--readers", type=int, choices=range(1,17), default=4)
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--cap", type=int, required=True)
    ap.add_argument("--count", type=int, default=32)
    ap.add_argument("--max-errors", type=int, default=5)
    ap.add_argument("--preview", action="store_true")
    ap.add_argument("--drain", action="store_true")
    ap.add_argument("--repeat-seconds", type=int, help="Run again after a pass, including after a temporary failure")
    args = ap.parse_args()
    if args.repeat_seconds is not None and (args.repeat_seconds < 1 or args.import_set or args.preview):
        ap.error("Repeat needs a positive interval and a live source")
    if args.import_set and args.medium != "video":
        ap.error("Only completed video sets may be imported")
    while True:
        try:
            print(json.dumps({"result":run(args)}), flush=True)
        except Exception as error:
            if not args.repeat_seconds:
                raise
            print(json.dumps({"retry_in":args.repeat_seconds,"error":type(error).__name__}), flush=True)
        if not args.repeat_seconds:
            break
        time.sleep(args.repeat_seconds)
