"""Maintain one account's visual vectors. One process per account, medium and recipe, with atomic batches.
Run from the installed search kit. Names of held connections and the expected database come from the caller.
"""
import argparse
import contextlib
import json
import math
import sys
import time
from threading import BoundedSemaphore
from pathlib import Path

import numpy as np
import make_picture_vector_set as builder

TOOLS = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(TOOLS / "run-sql-in-my-database" / "do-work"))

KIND = "picture-meaning"
LARGE_IMAGE_SLOT = BoundedSemaphore(1)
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


def store_many(cur, recordings, version):
    """Lock sources once, insert in bounded pages and check every moment before committing."""
    from psycopg2.extras import execute_values
    expected = {}
    for item, times, vectors in recordings:
        if len(times) != len(vectors) or not times or any(not math.isfinite(t) or t < 0 for t in times):
            raise ValueError("Invalid frame time or count")
        if any(a >= b for a, b in zip(times, times[1:])):
            raise ValueError("Frame times must increase")
        if item[0] in expected:
            raise ValueError("Duplicate source")
        expected[item[0]] = (item[1], times, vectors)
    cur.execute("""select id,byte_length from ns_file where scope='@namespace/files'
                   and id=any(%s) order by id for key share""", (list(expected),))
    if dict(cur.fetchall()) != {k:v[0] for k,v in expected.items()}:
        raise ValueError("Source changed")
    values = ((identity, KIND, version, t, 0, json.dumps(v.tolist(), allow_nan=False))
              for identity, (_, times, vectors) in expected.items() for t,v in zip(times,vectors))
    execute_values(cur, """insert into media_index_vectors
        (identity,result_kind,version,at_seconds,part,vec,kept_at) values %s on conflict do nothing""",
        values, template="(%s,%s,%s,%s,%s,%s::vector,now())", page_size=128)
    cur.execute("""select identity,at_seconds,dims from media_index_vectors where identity=any(%s) and result_kind=%s
                  and version=%s and part=0 order by identity,at_seconds""", (list(expected), KIND, version))
    positions = dict.fromkeys(expected, 0)
    for key,t,d in cur.fetchall():
        _, times, vectors = expected[key]
        i = positions[key]
        if i >= len(times) or d != vectors.shape[1] or not math.isfinite(t) or abs(t-times[i]) > .002:
            raise ValueError("Stored times or dimensions differ")
        positions[key] += 1
    if any(positions[k] != len(v[1]) for k,v in expected.items()):
        raise ValueError("Incomplete recording")


def store(cur, item, version, times, vectors):
    store_many(cur, [(item,times,vectors)], version)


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


def ensure_nearest_index(conn, cur, width):
    """The index the nearest-frame reads use (Media's picture search, media-search.ts NEAREST_SQL): HNSW over this kind's
    vectors at their width, built without blocking writes, once; a run where it exists does nothing. Why (Dec 16 2026):
    the nearest 400 of 142,243 frames was a full scan, 2,234 ms, cancelled by the page's statement timeout."""
    conn.commit()
    conn.autocommit = True
    try:
        cur.execute(f"""create index concurrently if not exists media_index_vectors_picture_meaning_hnsw on media_index_vectors
            using hnsw ((vec::vector({int(width)})) vector_cosine_ops) where result_kind = %s and dims = %s""", (KIND, int(width)))
    finally:
        conn.autocommit = False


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
            ensure_nearest_index(conn, cur, args.width)
            if args.import_set:
                manifest = {x["identity"]: x["bytes"] for x in json.load(sys.stdin)}
                count, group = 0, []
                for identity, times, vecs in import_set(args.import_set, version, recipe, args.every, args.width):
                    group.append(((identity, manifest[identity]), times, vecs))
                    count += len(times)
                if group:
                    store_many(cur, group, version)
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
        pixels = image.width * image.height
        if pixels > 120000000:
            raise ValueError("Image too large for in-memory decoding")
        # Serialize unusually large originals and close them before releasing the slot.
        with LARGE_IMAGE_SLOT if pixels > 16000000 else contextlib.nullcontext():
            try:
                image.draft("RGB", (512,512))
                image.thumbnail((768,768))
                return np.asarray(ImageOps.exif_transpose(image).convert("RGB"))
            finally:
                image.close()


def batch_images(base, rows, embed, args, conn, cur, version, metrics):
    from concurrent.futures import ThreadPoolExecutor
    from psycopg2.extras import execute_values
    pending, images, failed = [], [], []
    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=args.readers) as pool:
        futures = [pool.submit(read_image, base, row) for row in rows]
        for item, future in zip(rows, futures):
            try:
                images.append(future.result())
                pending.append(item)
            except Exception as error:
                failed.append(item[0])
                print(json.dumps({"failed":item[0],"reason":str(error)[:90]}), flush=True)
    metrics["image_read_decode_s"] = metrics.get("image_read_decode_s", 0.) + time.monotonic()-started
    if pending:
        vectors = validated(embed(images), len(images), args.width)
        started = time.monotonic()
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
        metrics["store_s"] += time.monotonic()-started
    return len(pending),len(failed)


def decode_batches(base, rows, every, readers):
    """Bound ready RGB memory to one queued batch per decoder plus the active batches.
    A single consumer owns the model and SQL. Errors discard that file's pending vectors.
    """
    from concurrent.futures import ThreadPoolExecutor
    from queue import Queue, Full
    from threading import Event
    ready = Queue(maxsize=readers)
    stop = Event()

    def send(item):
        while not stop.is_set():
            try:
                ready.put(item, timeout=.1)
                return
            except Full:
                continue

    def produce(row):
        frames = []
        started = time.monotonic()
        try:
            for t, rgb in builder.frames(base + row[0] + f"?min_height={builder.H}", every):
                if stop.is_set():
                    return
                frames.append((round(t, 3), rgb))
                if len(frames) == builder.BATCH:
                    send((row, frames, None, None))
                    frames = []
            send((row, frames, time.monotonic()-started, None))
        except Exception as error:
            send((row, [], time.monotonic()-started, type(error).__name__))

    with ThreadPoolExecutor(max_workers=readers) as pool:
        futures = [pool.submit(produce, row) for row in rows]
        left = len(rows)
        try:
            while left:
                item = ready.get()
                if item[2] is not None:
                    left -= 1
                yield item
        finally:
            stop.set()
            for future in futures:
                future.cancel()


def timed(metrics, key, fn, *args):
    start = time.monotonic()
    try:
        return fn(*args)
    finally:
        metrics[key] = metrics.get(key, 0.) + time.monotonic()-start


def stream_bytes(base):
    import http.client
    from urllib.parse import urlsplit
    url = urlsplit(base)
    if url.hostname != "127.0.0.1":
        return None
    try:
        with contextlib.closing(http.client.HTTPConnection(url.hostname, url.port, timeout=2)) as client:
            client.request("GET", url.path+"status")
            return json.load(client.getresponse())["read_bytes"]
    except (OSError, ValueError, KeyError, http.client.HTTPException):
        return None


def resource_sample():
    """Cumulative process peaks, plus CPU of children that have exited. Shared services excluded."""
    try:
        import resource
    except ImportError:
        return {}
    own = resource.getrusage(resource.RUSAGE_SELF)
    children = resource.getrusage(resource.RUSAGE_CHILDREN)
    scale = 1 if sys.platform == "darwin" else 1024
    return dict(worker_peak_rss_bytes=own.ru_maxrss * scale,
                child_peak_rss_bytes=children.ru_maxrss * scale,
                child_cpu_s=children.ru_utime + children.ru_stime)


def process(args, conn, cur, version):
    after = (-1, "")
    embed = None
    total = failures = consecutive = 0
    formats = [f for f in FORMATS if f.startswith(args.medium)]
    while True:
        start, cpu = time.monotonic(), time.process_time()
        before = resource_sample()
        prior_total, prior_failures = total, failures
        metrics = dict(frames=0, decode_worker_s=0., store_s=0., embed_s=0., load_s=0.)
        cur.execute(READ, (formats, args.cap, *after, KIND, version, args.count))
        rows = cur.fetchall()
        conn.commit()
        metrics["select_s"] = time.monotonic()-start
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
            embed = timed(metrics, "load_s", builder.open_clip_embedder, args.model, args.weights, args.threads, args.device)
        def measured_embed(images):
            metrics["frames"] += len(images)
            return timed(metrics, "embed_s", embed, images)
        opening = time.monotonic()
        with builder.files_stream(str(TOOLS / "live-namespace/do-work/files-stream.mjs"),
                                  [x[0] for x in selected], args.cap) as base:
            metrics["open_s"] = time.monotonic()-opening
            stills = [r for r in selected if r[2].startswith("image/") and r[2] != "image/gif" and r[1] <= 32 * 1024**2]
            for start_at in range(0, len(stills), builder.BATCH):
                n, errors = batch_images(base, stills[start_at:start_at+builder.BATCH], measured_embed, args, conn, cur, version, metrics)
                total += n
                failures += errors
                consecutive = 0 if n else consecutive + errors
                if consecutive >= args.max_errors:
                    raise RuntimeError("Image failure limit reached")
            videos = [row for row in selected if row not in stills]
            decoding = time.monotonic()
            pending, rejected = {}, set()
            finished = []
            def persist():
                nonlocal total
                if finished:
                    timed(metrics, "store_s", store_many, cur, finished, version)
                    timed(metrics, "store_s", conn.commit)
                    total += len(finished)
                    finished.clear()
            with contextlib.closing(decode_batches(base, videos, args.every, args.decoders)) as batches:
                for row, batch, elapsed, error in batches:
                    key = row[0]
                    if elapsed is not None:
                        metrics["decode_worker_s"] += elapsed
                    if key in rejected:
                        continue
                    try:
                        if error:
                            raise ValueError(error)
                        times, parts = pending.setdefault(key, ([], []))
                        if batch:
                            times.extend(t for t, _ in batch)
                            parts.append(validated(measured_embed([rgb for _, rgb in batch]), len(batch), args.width))
                        if elapsed is None:
                            continue
                        pending.pop(key)
                        finished.append((row, times, np.concatenate(parts)))
                        consecutive = 0
                    except Exception as exc:
                        pending.pop(key, None)
                        rejected.add(key)
                        conn.rollback()
                        failures += 1
                        consecutive += 1
                        print(json.dumps({"failed":key,"reason":error or type(exc).__name__}), flush=True)
                        if consecutive >= args.max_errors:
                            raise RuntimeError("Failure limit reached. Check the reader and encoder.") from exc
                    if len(finished) >= 8 or sum(len(r[1]) for r in finished) >= 128:
                        persist()
            persist()
            metrics["video_pipeline_s"] = time.monotonic()-decoding
            metrics["read_bytes"] = stream_bytes(base)
        metrics.update(resource_sample())
        if before:
            metrics["child_cpu_s"] -= before["child_cpu_s"]
        metrics.update(batch_completed=total-prior_total, batch_failed=failures-prior_failures)
        metrics.update(wall_s=time.monotonic()-start, worker_cpu_s=time.process_time()-cpu,
                       source_bytes=used, selected=len(selected), completed=total, failed=failures)
        print(json.dumps({k: round(v,4) if isinstance(v,float) else v for k,v in metrics.items()}), flush=True)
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
    ap.add_argument("--decoders", type=int, choices=range(1,9), default=2)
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
