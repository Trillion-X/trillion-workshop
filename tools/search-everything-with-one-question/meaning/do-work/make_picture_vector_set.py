"""Make a vector set of what a folder of videos shows: one frame every few seconds, with its time, as a picture vector.

  make_picture_vector_set.py --videos DIR --out DIR [--pattern GLOB] [--every SECONDS] [--lut FILE.cube]
                             [--proxy PATTERN] [--threads N] [--model NAME --pretrained TAG]

Writes, in --out, the two files of a vector set that tool:search-everything-with-one-question reads (see the README):
  frames.npy    float16, one L2-normalised row per frame
  frames.jsonl  one line per row: `video` (its name under --videos), `path` (the video), `t` (seconds), `decoded` (the file read)
  done.json     the videos finished, so a run that stops can be run again and goes on where it stopped
  vector-set.json  the `vector_set` member for the person's semantic-index-descriptor record, and the model that made the vectors

The default model is open_clip ViT-B-32 with the openai weights, the model tool:words-as-picture-vector turns words into
vectors with, so the two compare. It decodes key frames only, small (398x224), and keeps one every --every seconds (2).
--lut applies a 3D LUT (for log footage) before the model sees the frame. --proxy names a smaller copy of each video on the
same timeline to decode instead, as a pattern with {dir} (the video's folder) and {stem} (its name without extension), for
example '{dir}/../SUB/{stem}S03.MP4' for a camera that writes proxies beside its clips; results still name the original.
The videos are only read. Needs ffmpeg, numpy and, for the model, torch, open_clip_torch and Pillow.
"""
import argparse
import contextlib
import math
from pathlib import Path
import glob
import json
import os
import re
import subprocess
import threading

import numpy as np
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[3] / 'content-identity' / 'read-data'))
from made_from import FFMPEG, identity_of_file_bytes  # noqa: E402

W, H = 398, 224  # 16:9 at the model's short side
BATCH = 64


def frames(path, every, lut=None):
    """(seconds, RGB array H x W x 3) for one frame every `every` seconds, decoding key frames only."""
    vf = f"select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,{every - 0.05})',scale={W}:{H}:flags=fast_bilinear"
    if lut:
        vf += f",lut3d='{lut}'"
    vf += ",showinfo"
    # A damaged stream must fail the recording instead of publishing only its first moments.
    # Bound filtering and raw output too. FFmpeg otherwise gives each decoder more pools per core.
    p = subprocess.Popen([FFMPEG, "-nostdin", "-hide_banner", "-xerror", "-filter_threads", "1",
                          "-threads", "2", "-skip_frame", "nokey", "-i", path,
                          "-an", "-vf", vf, "-fps_mode", "vfr", "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    times, err = [], []

    def read_err():
        for line in p.stderr:
            m = re.search(rb"\bn:\s*(\d+)\s+pts:\s*\S+\s+pts_time:\s*(\S+)", line)
            if m:
                times.append((int(m.group(1)), m.group(2)))
            elif b"showinfo" not in line:
                err.append(re.sub(r"https?://\S+", "[stream]", line.decode(errors="replace").strip()))
                del err[:-8]

    t = threading.Thread(target=read_err)
    t.start()
    size, i = W * H * 3, 0
    try:
        while True:
            buf = p.stdout.read(size)
            if not buf:
                break
            if len(buf) != size:
                raise RuntimeError("Truncated frame")
            for _ in range(100):
                if len(times) > i or not t.is_alive():
                    break
                t.join(0.01)
            if i >= len(times) or times[i][0] != i or not math.isfinite(float(times[i][1])):
                raise RuntimeError("Decoder did not report a frame timestamp")
            yield float(times[i][1]), np.frombuffer(buf, np.uint8).reshape(H, W, 3)
            i += 1
        p.wait()
    finally:
        p.stdout.close()
        if p.poll() is None:
            p.kill()
            p.wait()
        t.join()
        p.stderr.close()
    if p.returncode or len(times) != i:
        raise RuntimeError(f"Frame decode failed (exit {p.returncode}): {err}")


def decoded_file(path, proxy):
    if not proxy:
        return path
    stem = os.path.splitext(os.path.basename(path))[0]
    candidate = os.path.normpath(proxy.format(dir=os.path.dirname(path), stem=stem))
    return candidate if os.path.exists(candidate) else path


@contextlib.contextmanager
def files_stream(program, identities, cap):
    """Keep the private loopback address in memory only. The installed reader owns range budgets."""
    if not cap or cap <= 0 or not identities or any(not re.fullmatch(r"1f:[0-9a-f]{64}", x) for x in identities):
        raise ValueError("Files needs identities and a positive read budget in bytes")
    with subprocess.Popen(["node", program], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as reader:
        try:
            caller = os.environ.get("FILES_CALLER")
            options = dict(identities=identities, caller=caller, read_cap_bytes=cap)
            if not caller:
                if os.environ.get("WF_RUN"):
                    raise ValueError("This workflow needs a released FILES_CALLER")
                # Standalone builders own their stream and keep the same budget on restart.
                from made_from import identity_of_bytes
                options["caller"] = "picture-" + identity_of_bytes(json.dumps(sorted(set(identities))).encode())[3:]
                options["release"] = dict(lane="picture-vectors", lead="make_picture_vector_set", cap_bytes=cap)
            print(json.dumps(options),
                  file=reader.stdin, flush=True)
            base = reader.stdout.readline().strip()
            if not base.startswith("http://127.0.0.1:") or not base.endswith("/"):
                raise RuntimeError("Files reader did not start")
            yield base
        finally:
            reader.stdin.close()
            try:
                reader.wait(timeout=10)
            except subprocess.TimeoutExpired:
                reader.kill()


def build(videos, out, embed, every=2.0, lut=None, proxy=None, pattern="*", model="", log=print,
          identities=None, stream=None):
    """Add every video under `videos` matching `pattern` and not yet in done.json to the set in `out`.

    `embed(list of RGB arrays) -> array (n, d)` is the picture model; rows are normalised and kept as float16.
    """
    if not math.isfinite(every) or every <= 0:
        raise ValueError("Sampling interval must be positive and finite")
    os.makedirs(out, exist_ok=True)
    done_path = os.path.join(out, "done.json")
    vec_path, rows_path = os.path.join(out, "frames.npy"), os.path.join(out, "frames.jsonl")
    recipe = dict(model=model, every_seconds=every, proxy=proxy, size=[W, H],
                  source="Files" if stream else os.path.realpath(videos),
                  lut=identity_of_file_bytes(lut) if lut else None)
    config = Path(out, "recipe.json")
    if config.exists():
        if json.loads(config.read_text()) != recipe:
            raise ValueError("Incompatible vector set. Choose a separate output for this recipe")
    elif any(os.path.exists(p) for p in (done_path, vec_path, rows_path)):
        raise ValueError("Existing vectors lack a recipe. Keep them and use a new output")
    else:
        with config.open("x") as f:
            json.dump(recipe, f)
    # Finish an interrupted publication before reading the prior rows. Only a complete staged pair is published.
    marker = Path(out, "publishing")
    def publish():
        for staged, final in ((vec_path + ".tmp.npy", vec_path), (rows_path + ".tmp", rows_path)):
            if os.path.exists(staged):
                os.replace(staged, final)
        marker.unlink()
    if marker.exists():
        publish()
    vectors = [np.load(vec_path, mmap_mode="r")] if os.path.exists(vec_path) else []
    all_rows = [json.loads(line) for line in open(rows_path)] if os.path.exists(rows_path) else []
    if sum(len(v) for v in vectors) != len(all_rows):
        raise SystemExit(f"{vec_path} and {rows_path} disagree on how many frames there are; nothing was added")
    done = {row["video"] for row in all_rows}
    paths = sorted(set(identities)) if stream else sorted(p for p in glob.glob(os.path.join(videos, pattern)) if os.path.isfile(p))
    added = 0
    for n, path in enumerate(paths, 1):
        name = path if stream else os.path.relpath(path, videos)
        if name in done:
            continue
        decode = stream + path + f"?min_height={H}" if stream else decoded_file(path, proxy)
        rows, batch, got = [], [], []

        def flush():
            if batch:
                v = np.asarray(embed(batch), dtype=np.float32)
                if v.ndim != 2 or len(v) != len(batch) or not v.shape[1]:
                    raise ValueError("Expected one vector per frame")
                norms = np.linalg.norm(v, axis=1, keepdims=True)
                if not np.isfinite(norms).all() or not (norms > 0).all():
                    raise ValueError("Model returned a zero or nonfinite vector")
                got.append((v / norms).astype(np.float16))
                batch.clear()

        for sec, rgb in frames(decode, every, lut):
            batch.append(rgb)
            rows.append({"video": name, "path": path if stream else os.path.abspath(path), "t": round(sec, 3),
                         "decoded": path if stream else os.path.abspath(decode)})
            if len(batch) == BATCH:
                flush()
        flush()
        if not got:
            raise ValueError(f"No frames decoded for {name}")
        vectors.append(np.concatenate(got))
        all_rows.extend(rows)
        np.save(vec_path + ".tmp.npy", np.concatenate(vectors))
        with open(rows_path + ".tmp", "w") as f:
            f.writelines(json.dumps(r) + "\n" for r in all_rows)
        marker.touch()
        publish()
        done.add(name)
        added += len(rows)
        log(f"{n}/{len(paths)} {name} {len(rows)} frames")
    def save(name, value):
        tmp = Path(out, name + ".tmp")
        tmp.write_text(json.dumps(value, indent=1))
        tmp.replace(Path(out, name))
    save("done.json", sorted(done))
    save("vector-set.json",
        {"vector_set": {"items": {"file": rows_path}, "vectors": {"file": vec_path},
                                  "points_to": {"file": "path", "start": "t"}},
                   "model": model, "every_seconds": every, "frames": len(all_rows)})
    return {"frames": len(all_rows), "added": added, "videos_done": len(done), "out": out}


def emit_frames(out):
    """Read a completed set without loading any model or reading the recordings again."""
    folder = Path(out)
    descriptor = json.loads((folder / "vector-set.json").read_text())
    vectors = np.load(folder / "frames.npy", mmap_mode="r")
    if len(vectors) != descriptor["frames"]:
        raise ValueError("Incomplete vector set")
    with (folder / "frames.jsonl").open() as rows:
        for line, vector in zip(rows, vectors, strict=True):
            row = json.loads(line)
            print(json.dumps(dict(path=row["path"], t=row["t"], v=vector.tolist(),
                                  model=descriptor["model"], every=descriptor["every_seconds"]), allow_nan=False))


def open_clip_embedder(model_name, pretrained, threads, device="cpu"):
    import open_clip
    import torch
    from PIL import Image

    torch.set_num_threads(threads)
    model, _, preprocess = open_clip.create_model_and_transforms(model_name, pretrained=pretrained)
    model = model.to(device).eval()

    def embed(rgbs):
        with torch.inference_mode():
            batch = torch.stack([preprocess(Image.fromarray(rgb)) for rgb in rgbs])
            return model.encode_image(batch.to(device)).float().cpu().numpy()
    return embed


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    source = ap.add_mutually_exclusive_group(required=True)
    source.add_argument("--videos", help="the folder of videos (only read)")
    source.add_argument("--identity", action="append", help="Files identity, repeat for more recordings")
    source.add_argument("--emit-frames", action="store_true", help="read a finished set as JSON lines with vectors")
    ap.add_argument("--files-stream", help="installed Files range reader (files-stream.mjs)")
    ap.add_argument("--read-cap-bytes", type=int, help="total Files read budget for this run")
    ap.add_argument("--out", required=True, help="the folder of the vector set; run again to add new videos")
    ap.add_argument("--pattern", default="*", help="which files in --videos (default every file)")
    ap.add_argument("--every", type=float, default=2.0, help="seconds between kept frames (default 2)")
    ap.add_argument("--lut", help="a 3D LUT (.cube) applied before the model sees a frame")
    ap.add_argument("--proxy", help="a smaller copy on the same timeline to decode instead: {dir} and {stem} are filled in")
    ap.add_argument("--threads", type=int, default=2, help="torch threads (default 2)")
    ap.add_argument("--device", default="cpu", help="Torch device, for example cuda or mps")
    ap.add_argument("--model", default="ViT-B-32")
    ap.add_argument("--pretrained", default="openai")
    a = ap.parse_args()
    if a.emit_frames:
        emit_frames(a.out)
        sys.exit(0)
    if a.identity and (not a.files_stream or a.proxy):
        ap.error("Files identities require --files-stream and cannot use local proxy paths")
    with (files_stream(a.files_stream, a.identity, a.read_cap_bytes) if a.identity else contextlib.nullcontext()) as stream:
        encoder = None
        def embed(batch):
            global encoder
            if encoder is None:
                encoder = open_clip_embedder(a.model, a.pretrained, a.threads, a.device)
            return encoder(batch)
        result = build(a.videos, a.out, embed, a.every, a.lut, a.proxy, a.pattern, f"open_clip {a.model} {a.pretrained}",
                       log=lambda line: print(line, flush=True), identities=a.identity, stream=stream)
    print(json.dumps({"result": result}))
