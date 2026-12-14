#!/usr/bin/env python3
"""Make a video of a reference character (a picture) doing the movement of the person in a source video, frame for frame.

PURPOSE: the person in a source video is replaced, in place, by the character in a reference picture (for example a
plain grey mannequin). The body follows the person's measured pose in every frame; everything outside the person's
region is the source's own pixels by default. Optional neutral background mode uses a plain canvas and pose-only control, never direct source pixels in the output composite. A pose-driven video model running on this computer (default: Wan 2.1 VACE 1.3B
through diffusers, on Apple silicon's GPU) paints the region. No hosted provider is called.

HOW (each piece small and checked by test/test_animate_a_character.py):
  1. decode every source frame on its own grid (ffmpeg, no retiming);
  2. read the person's joints per frame from a pose.keypoints.v1 track (tool:read-peoples-poses-from-a-video);
  3. one fixed crop window around everywhere the person goes, sized to the model's grid (multiples of 16);
  4. per frame, the person's region (joint box grown by `box_margin` body heights) is the mask; inside it the
     control picture is the pose drawn as an OpenPose skeleton, outside it the source crop;
  5. frames are made in segments of at most `segment_frames` (4k+1); each later segment starts `overlap_frames`
     before the previous one ended and keeps those frames as already made, so the joins carry the same body;
  6. the made crop goes back into the source frame through the feathered mask, and the frames are encoded at the
     source's exact frame rate: one output frame per source frame, always.

USAGE: <tool env>/bin/python animate_a_character.py --request REQUEST.json
REQUEST.json:
{
  "source_video": "/path/source.mp4",
  "pose_track": "/path/source.pose.json",          pose.keypoints.v1 of exactly that video
  "track_id": 1,                                     optional; default the track seen in the most frames
  "reference_image": "/path/mannequin.png",          the character (make_a_mannequin_picture.py makes a grey one)
  "person_masks": "/path/folder",                    optional: person-00000.png... (255 = the person), as
                                                     tool measure-graphics-on-the-person's analyze writes them; the
                                                     region is that silhouette plus the posed limbs, grown by
                                                     mask_grow body heights. Without it, the joint box is the region.
  "model_dir": "/path/Wan2.1-VACE-1.3B-diffusers",   weights fetched by set_up_the_environment.sh
  "components_dir": "/path/other-Wan-VACE",          optional: text_encoder, tokenizer and vae read from here when
                                                     model_dir has none (the 1.3B and 14B ship the same files)
  "depth_model_dir": "/path/Depth-Anything-V2",      needed for control "depth" or "depth_pose" (transformers
                                                     depth estimation, run on the same crops the model sees)
  "work": "/path/work-folder",                       new source-frames, control and out-frames subfolders; never reuse them
  "out": "/path/out.mp4",
  "settings": {"steps": 30, "guidance": 5.0, "seed": 0, "pixels": 230400, "segment_frames": 21,
               "overlap_frames": 4, "box_margin": 0.35, "feather": 4, "device": "mps", "prompt": "...",
               "negative_prompt": "...", "conditioning_scale": 1.0, "max_frames": null,
               "background_mode": "source"}
}
The last line printed is {"result": {...}} or {"error": "..."}; exit 0 or 2.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import tempfile
import sys
import time
from pathlib import Path
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG, made_from_of  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

DEFAULTS = {
    "steps": 30,
    "guidance": 5.0,
    "seed": 0,
    "pixels": 480 * 480,
    "segment_frames": 21,
    "overlap_frames": 4,
    "box_margin": 0.35,
    "feather": 4,
    "mask_grow": 0.04,
    "crop": "follow",
    "carry_made_frames": False,   # True: a segment's first frames are the made ones (measured Dec 8 2026: later
                                  # segments then drifted to a dark figure with skeleton lines); False: every segment
                                  # is made fresh from the pose and the reference, and the overlap keeps the earlier one
    "seed_per_segment": False,
    "follow_smooth": 6,
    "device": "mps",
    "control": "pose",            # what the masked region shows the model: "pose" (an OpenPose skeleton on black),
                                  # "depth" (the source's own depth there, so the body keeps the person's shape and
                                  # limb widths) or "depth_pose" (that depth with the skeleton drawn over it)
    "conditioning_scale": 1.0,
    "pose_opacity": 1.0,          # "depth_pose" only: how strongly the skeleton shows over the depth (0..1); below 1
                                  # the limbs' direction and left/right colours guide the model while the depth keeps
                                  # the body's shape, and the lines are less likely to be painted onto the body
    "max_frames": None,
    "background_mode": "source",  # "neutral": no source pixels in control or output canvas; separate visual review required
    "prompt": ("A smooth matte grey mannequin with a featureless oval head, no face, no hair and no clothes, "
               "the same plain grey all over its body, moving exactly as posed. Natural daylight, sharp, realistic."),
    "negative_prompt": ("human skin, face, eyes, hair, clothes, hoodie, shirt, shorts, shoes, text, watermark, "
                        "blurry, distorted body, extra limbs, deformed hands, low quality, flicker"),
}

# OpenPose-18 drawing (the convention pose-control video models were trained on). COCO-17 is mapped to it and the
# neck is the middle of the shoulders.
COCO_TO_OPENPOSE = {0: 0, 6: 2, 8: 3, 10: 4, 5: 5, 7: 6, 9: 7, 12: 8, 14: 9, 16: 10, 11: 11, 13: 12, 15: 13,
                    2: 14, 1: 15, 4: 16, 3: 17}
LIMBS = [(1, 2), (1, 5), (2, 3), (3, 4), (5, 6), (6, 7), (1, 8), (8, 9), (9, 10), (1, 11), (11, 12), (12, 13),
         (1, 0), (0, 14), (14, 16), (0, 15), (15, 17)]
COLORS = [(255, 0, 0), (255, 85, 0), (255, 170, 0), (255, 255, 0), (170, 255, 0), (85, 255, 0), (0, 255, 0),
          (0, 255, 85), (0, 255, 170), (0, 255, 255), (0, 170, 255), (0, 85, 255), (0, 0, 255), (85, 0, 255),
          (170, 0, 255), (255, 0, 255), (255, 0, 170), (255, 0, 85)]


class Refusal(Exception):
    pass


def log(message):
    print(f"[animate] {message}", file=sys.stderr, flush=True)


# ---------- pure pieces (tested without a model) ----------

def openpose_points(kp, min_conf):
    """COCO-17 [[x, y, c]] -> 18 OpenPose points (None where unseen)."""
    pts = [None] * 18
    for coco, op in COCO_TO_OPENPOSE.items():
        x, y, c = kp[coco]
        if c >= min_conf:
            pts[op] = (float(x), float(y))
    if kp[5][2] >= min_conf and kp[6][2] >= min_conf:
        pts[1] = ((kp[5][0] + kp[6][0]) / 2.0, (kp[5][1] + kp[6][1]) / 2.0)
    return pts


def person_box(kp, min_conf, margin):
    """The person's region: the box round the seen joints, grown by `margin` body heights on every side."""
    seen = [(x, y) for x, y, c in kp if c >= min_conf]
    if len(seen) < 3:
        return None
    xs, ys = [p[0] for p in seen], [p[1] for p in seen]
    height = max(max(ys) - min(ys), max(xs) - min(xs), 1.0)
    m = margin * height
    return (min(xs) - m, min(ys) - m, max(xs) + m, max(ys) + m)


def union_box(boxes):
    boxes = [b for b in boxes if b]
    return (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))


def model_grid(crop_w, crop_h, pixels):
    """Width and height for the model: the crop's shape, about `pixels` in area, each a multiple of 16."""
    scale = math.sqrt(pixels / float(crop_w * crop_h))
    w = max(16, int(round(crop_w * scale / 16.0)) * 16)
    h = max(16, int(round(crop_h * scale / 16.0)) * 16)
    return w, h


def crop_window(box, frame_w, frame_h, aspect):
    """A window of the given width/height aspect that holds `box`, moved (not cut) to stay inside the frame."""
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0
    if w / h < aspect:
        w = h * aspect
    else:
        h = w / aspect
    # Outward integer bounds are required: rounding size and origin
    # separately can leave visible source pixels outside the fixed crop.
    vx0, vy0 = max(0, min(frame_w, math.floor(x0))), max(0, min(frame_h, math.floor(y0)))
    vx1, vy1 = max(0, min(frame_w, math.ceil(x1))), max(0, min(frame_h, math.ceil(y1)))
    w = min(frame_w, max(1, math.ceil(w), vx1 - vx0))
    h = min(frame_h, max(1, math.ceil(h), vy1 - vy0))
    cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0
    left = min(max(round(cx - w / 2.0), max(0, vx1 - w)), min(frame_w - w, vx0))
    top = min(max(round(cy - h / 2.0), max(0, vy1 - h)), min(frame_h - h, vy0))
    return left, top, w, h


def crop_windows(boxes, frame_w, frame_h, pixels, mode="follow", smooth=6):
    """One crop window (left, top, width, height) per frame, all the same size. "fixed": one window round everywhere
    the person goes. "follow": a window the size of the person's largest single region, centred on their region in
    each frame (centres averaged over +-smooth frames so the window glides), so the body fills the model's grid."""
    if mode == "fixed":
        whole = union_box(boxes)
        gw, gh = model_grid(whole[2] - whole[0], whole[3] - whole[1], pixels)
        return [crop_window(whole, frame_w, frame_h, gw / gh)] * len(boxes)
    if mode != "follow":
        raise Refusal('crop must be "follow" or "fixed"')
    bw = max(b[2] - b[0] for b in boxes)
    bh = max(b[3] - b[1] for b in boxes)
    gw, gh = model_grid(bw, bh, pixels)
    aspect = gw / gh
    w, h = (bh * aspect, bh) if bw / bh < aspect else (bw, bw / aspect)
    # Round the visible region outwards; the crop must contain it even when
    # its edges are fractional or the person's region crosses the frame edge.
    visible = [(max(0, min(frame_w, math.floor(b[0]))), max(0, min(frame_h, math.floor(b[1]))),
                max(0, min(frame_w, math.ceil(b[2]))), max(0, min(frame_h, math.ceil(b[3]))))
               for b in boxes]
    w = min(frame_w, max(math.ceil(w), max(b[2] - b[0] for b in visible)))
    h = min(frame_h, max(math.ceil(h), max(b[3] - b[1] for b in visible)))
    centres = [((b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0) for b in boxes]
    out = []
    for i in range(len(boxes)):
        near = centres[max(0, i - smooth): i + smooth + 1]
        x = sum(c[0] for c in near) / len(near)
        y = sum(c[1] for c in near) / len(near)
        # Smoothing is a preference, not permission to cut off the person.
        x0, y0, x1, y1 = visible[i]
        left = min(max(round(x - w / 2.0), max(0, x1 - w)), min(frame_w - w, x0))
        top = min(max(round(y - h / 2.0), max(0, y1 - h)), min(frame_h - h, y0))
        out.append((left, top, w, h))
    return out


def segment_plan(frames, segment_frames, overlap):
    """Segments [(start, length, keep)] covering frames 0..frames-1. Each length is 4k+1 and at most segment_frames;
    `keep` frames at a segment's start are already made by the one before. Every frame is made exactly once."""
    if segment_frames < 5 or (segment_frames - 1) % 4:
        raise Refusal("segment_frames must be 4k+1 and at least 5")
    if overlap < 1 or overlap >= segment_frames - 4:
        raise Refusal("overlap_frames must be at least 1 and leave at least 4 new frames per segment")
    if frames < 5:
        raise Refusal("the clip needs at least 5 frames")

    def at_most(x):
        return ((x - 1) // 4) * 4 + 1

    def at_least(x):
        return ((x + 2) // 4) * 4 + 1

    plan, made = [], 0
    while made < frames:
        if made == 0:
            length = min(segment_frames, at_most(frames))
            start = 0
        else:
            length = min(segment_frames, at_least(frames - made + overlap), at_most(frames))
            # A short clip may have fewer usable frames than the requested overlap.
            # Keep at most length - 1 old frames so every iteration makes progress.
            start = max(0, min(max(made - overlap, made - length + 1), frames - length))
        plan.append((start, length, made - start))
        made = start + length
    return plan


# ---------- pictures ----------

def draw_skeleton(draw, pts, offset, scale, stick):
    ox, oy = offset
    for (a, b), color in zip(LIMBS, COLORS):
        if pts[a] is None or pts[b] is None:
            continue
        xa, ya = (pts[a][0] - ox) * scale[0], (pts[a][1] - oy) * scale[1]
        xb, yb = (pts[b][0] - ox) * scale[0], (pts[b][1] - oy) * scale[1]
        draw.line([(xa, ya), (xb, yb)], fill=tuple(int(c * 0.6) for c in color), width=stick)
    for i, p in enumerate(pts):
        if p is None:
            continue
        x, y = (p[0] - ox) * scale[0], (p[1] - oy) * scale[1]
        r = max(2, stick // 2 + 1)
        draw.ellipse([x - r, y - r, x + r, y + r], fill=COLORS[i])


def pose_over(picture, pts, offset, scale, stick, opacity=1.0):
    """The skeleton drawn over a picture at `opacity` (1: the plain drawing; 0: the picture unchanged)."""
    from PIL import Image, ImageDraw

    drawn = picture.copy()
    draw_skeleton(ImageDraw.Draw(drawn), pts, offset, scale, stick)
    if opacity >= 1.0:
        return drawn
    return Image.blend(picture, drawn, max(0.0, float(opacity)))


def draw_skeleton_mask(draw, pts, offset, scale, width):
    """The body's limbs as thick white lines: the region a body in this pose covers, for the mask."""
    ox, oy = offset
    for a, b in LIMBS:
        if pts[a] is None or pts[b] is None:
            continue
        draw.line([((pts[a][0] - ox) * scale[0], (pts[a][1] - oy) * scale[1]),
                   ((pts[b][0] - ox) * scale[0], (pts[b][1] - oy) * scale[1])], fill=255, width=width)
    for p in pts:
        if p is not None:
            x, y = (p[0] - ox) * scale[0], (p[1] - oy) * scale[1]
            draw.ellipse([x - width / 2, y - width / 2, x + width / 2, y + width / 2], fill=255)


def read_bound_pose(source, pose_file):
    """Refuse stale or unrelated pose evidence before decoding or model work."""
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent /
                           "track-and-compare-movement" / "do-work"))
    from estimate_pose import content_digest

    track = json.loads(Path(pose_file).read_text(encoding="utf-8"))
    video = track.get("video") if isinstance(track, dict) else None
    if (not isinstance(video, dict) or track.get("schema") != "pose.keypoints.v1"
            or video.get("content_digest") != content_digest(source)):
        raise Refusal("pose track is not bound to the exact source video bytes; measure that video again")
    return track


def pick_track(track, track_id):
    persons = track.get("persons") or []
    if not persons:
        raise Refusal("the pose track has no person")
    if track_id is not None:
        for p in persons:
            if p.get("track_id") == track_id:
                return p
        raise Refusal(f"track_id {track_id} is not in the pose track")
    return max(persons, key=lambda p: len(p.get("frames") or []))


def probe(video):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
                          "stream=width,height,r_frame_rate,nb_read_frames", "-of", "json", str(video)],
                         capture_output=True, text=True, check=True).stdout
    s = json.loads(out)["streams"][0]
    return int(s["width"]), int(s["height"]), s["r_frame_rate"], int(s["nb_read_frames"])


def require_single_source_video(video):
    """A file digest alone cannot bind a pose track to one of several video streams."""
    try:
        streams = json.loads(subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries",
             "stream=index", "-of", "json", str(video)],
            capture_output=True, text=True, check=True
        ).stdout)["streams"]
    except (subprocess.CalledProcessError, ValueError, KeyError, TypeError) as error:
        raise Refusal("cannot verify source video stream inventory") from error
    if not isinstance(streams, list) or len(streams) != 1:
        raise Refusal("source must contain exactly one video stream; select the intended stream and measure its pose again")


# One tenth of a millisecond allows container timestamp rounding but not a retimed frame.
FRAME_GRID_TOLERANCE_S = 0.0001


def checked_frame_grid(video, metadata):
    """Reuse the independent decoded-timestamp owner; refuse unsupported VFR."""
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent /
                           "read-a-videos-shape" / "do-work"))
    from read_videos_shape import Refusal as GridRefusal, probe_frame_grid

    try:
        grid = probe_frame_grid(str(video), FRAME_GRID_TOLERANCE_S)
    except GridRefusal as error:
        raise Refusal(f"cannot preserve source frame timing: {error}") from error
    width, height, rate, count = metadata
    num, den = map(int, rate.split("/"))
    if ((grid["width"], grid["height"], grid["frames"]) != (width, height, count)
            or den <= 0 or num <= 0
            or not math.isclose(grid["fps"], num / den, rel_tol=1e-9)):
        raise Refusal("decoded frame grid disagrees with the encoding rate, size or count")
    return grid


def checked_pose_frames(track, person, source_grid):
    """Check the exact selected pose grid before decoding or model work."""
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent /
                           "track-and-compare-movement" / "read-data"))
    from same_time_pose import validate_pose_track_grid

    try:
        frames, _ = validate_pose_track_grid(
            track, person["track_id"], expected_frames=source_grid["frames"],
            expected_fps=source_grid["fps"],
            size=(source_grid["width"], source_grid["height"]),
            tolerance=FRAME_GRID_TOLERANCE_S)
    except (ValueError, TypeError, KeyError) as error:
        raise Refusal(f"source pose grid is invalid: {error}") from error
    return frames


def check_encoded_grid(video, source_grid, expected_metadata):
    """Check the private candidate before it can become the output file."""
    # A character derivative is a silent picture track. Check all streams,
    # not only v:0, so unexpected audio, subtitles or attached data cannot
    # be retained with otherwise valid frame timing.
    try:
        streams = json.loads(subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type",
             "-of", "json", str(video)], capture_output=True, text=True, check=True
        ).stdout)["streams"]
    except (subprocess.CalledProcessError, ValueError, KeyError, TypeError) as error:
        raise Refusal("cannot verify output stream inventory") from error
    if streams != [{"codec_type": "video"}]:
        raise Refusal("character output must contain exactly one video stream and no audio or other streams")
    metadata = probe(video)
    if metadata != expected_metadata:
        raise Refusal(f"output metadata {metadata} differs from expected {expected_metadata}")
    grid = checked_frame_grid(video, metadata)
    error = max(abs(a - b) for a, b in zip(
        source_grid["timestamps_s"], grid["timestamps_s"]))
    if error > FRAME_GRID_TOLERANCE_S:
        raise Refusal(f"output frame timing differs from source by {error:.6f} s")
    return metadata, error


def fresh_frame_folder(folder):
    """Reserve a new generated-frame folder; never erase or reuse earlier evidence."""
    try:
        folder.mkdir(parents=True, exist_ok=False)
    except FileExistsError as error:
        raise Refusal(f"generated frame folder already exists: {folder}; choose a fresh work folder") from error


def reserve_output_frame_folders(work):
    """Check all generated directories before creating any; mkdir still guards races."""
    for name in ("source-frames", "control", "out-frames"):
        folder = work / name
        if folder.exists() or folder.is_symlink():
            raise Refusal(f"generated frame folder already exists: {folder}; choose a fresh work folder")
    fresh_frame_folder(work / "control")
    fresh_frame_folder(work / "out-frames")


def decode(video, folder):
    fresh_frame_folder(folder)
    subprocess.run([FFMPEG, "-v", "error", "-y", "-i", str(video), "-map", "0:v:0", "-fps_mode", "passthrough",
                    str(folder / "%05d.png")], check=True)
    return sorted(folder.glob("[0-9]*.png"))


def check_decoded_frames(frames, source_size, count):
    """Refuse decoded pictures that do not share the measured pose coordinate grid."""
    from PIL import Image
    if len(frames) != count:
        raise Refusal(f"decoded {len(frames)} frames but the stream says {count}")
    for i, path in enumerate(frames):
        try:
            with Image.open(path) as frame:
                if frame.size != source_size:
                    raise Refusal(f"decoded frame {i} has size {frame.size}, expected {source_size}")
                frame.verify()
        except OSError as error:
            raise Refusal(f"decoded frame {i} is unreadable") from error


def encode(folder, rate, out, *, verify=None):
    """Encode privately, then publish the new local file without replacing an existing path."""
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    sidecar = made_from_of(out)
    if sidecar.exists() or sidecar.is_symlink():
        raise Refusal("output provenance already exists; choose a new output path")
    # FFmpeg -n alone can exit successfully when a destination already exists.
    # A same-directory temporary file plus an exclusive hard link makes a late
    # collision an explicit refusal even on those FFmpeg builds.
    fd, name = tempfile.mkstemp(prefix=".character-", suffix=".mp4", dir=out.parent)
    os.close(fd)
    try:
        subprocess.run([FFMPEG, "-v", "error", "-y", "-framerate", rate, "-i", str(folder / "%05d.png"),
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "14", "-r", rate, name], check=True)
        evidence = verify(Path(name)) if verify is not None else None
        receipt = made_from_of(name)
        if not receipt.is_file():
            raise Refusal("encoded candidate has no made-from receipt")
        try:
            os.link(name, out)
        except FileExistsError:
            raise Refusal("output already exists; choose a new output path")
        try:
            # The receipt is bound to bytes, not the temporary output name.
            # Keep the original encoder receipt rather than inventing one later.
            os.link(receipt, sidecar)
        except OSError as error:
            if out.exists() and os.path.samefile(name, out):
                out.unlink()
            raise Refusal("could not retain output provenance; choose a new output path") from error
        return evidence
    finally:
        made_from_of(name).unlink(missing_ok=True)
        Path(name).unlink(missing_ok=True)


# ---------- the model ----------

def check_model_segment(frames, segment_index, length, size):
    """A correctly timed encoder cannot repair a wrongly shaped model frame."""
    from PIL import Image
    if len(frames) != length:
        raise Refusal(f"segment {segment_index} returned {len(frames)} frames for {length}")
    for i, frame in enumerate(frames):
        if not isinstance(frame, Image.Image) or frame.size != size or frame.mode != "RGB":
            raise Refusal(f"segment {segment_index} frame {i} must be an RGB picture on model grid {size}")


def component_folder(model_dir, components_dir, name):
    """Where a pipeline part is read: model_dir/name, else components_dir/name (the 14B download leaves out the text
    encoder, tokenizer and VAE, which are byte-identical to the 1.3B's)."""
    own = Path(model_dir) / name
    if own.is_dir() or not components_dir:
        return Path(model_dir), name
    if not (Path(components_dir) / name).is_dir():
        raise Refusal(f"neither model_dir nor components_dir has {name}")
    return Path(components_dir), name


def local_model_folder(value, name):
    """A local-only transformation must never resolve a missing path as a Hub model ID."""
    if not value or not Path(value).is_dir():
        raise Refusal(f"{name} must be an existing local directory: {value}")
    return Path(value).resolve()


def load_pipeline(model_dir, device, components_dir=None):
    model_dir = local_model_folder(model_dir, "model_dir")
    if components_dir is not None:
        components_dir = local_model_folder(components_dir, "components_dir")
    import torch
    from diffusers import AutoencoderKLWan, WanVACEPipeline
    from transformers import AutoTokenizer, UMT5EncoderModel

    root, sub = component_folder(model_dir, components_dir, "vae")
    vae = AutoencoderKLWan.from_pretrained(root, subfolder=sub, torch_dtype=torch.float32, local_files_only=True)
    extra = {}
    if components_dir and not (Path(model_dir) / "text_encoder").is_dir():
        root, sub = component_folder(model_dir, components_dir, "text_encoder")
        extra["text_encoder"] = UMT5EncoderModel.from_pretrained(root, subfolder=sub, torch_dtype=torch.bfloat16, local_files_only=True)
        root, sub = component_folder(model_dir, components_dir, "tokenizer")
        extra["tokenizer"] = AutoTokenizer.from_pretrained(root, subfolder=sub, local_files_only=True)
    pipe = WanVACEPipeline.from_pretrained(model_dir, vae=vae, torch_dtype=torch.bfloat16, local_files_only=True, **extra)
    return pipe.to(device)


def depth_pictures(crops, model_dir, device):
    """The depth of each crop as a grey picture (near is light), each scaled to its own 1st..99th percentile."""
    model_dir = local_model_folder(model_dir, "depth_model_dir")
    import numpy as np
    import torch
    from PIL import Image
    from transformers import AutoImageProcessor, AutoModelForDepthEstimation

    processor = AutoImageProcessor.from_pretrained(model_dir, local_files_only=True)
    model = AutoModelForDepthEstimation.from_pretrained(model_dir, local_files_only=True).to(device).eval()
    out = []
    for crop in crops:
        inputs = {k: v.to(device) for k, v in processor(images=crop, return_tensors="pt").items()}
        with torch.no_grad():
            depth = model(**inputs).predicted_depth
        depth = torch.nn.functional.interpolate(depth[:, None], size=(crop.height, crop.width), mode="bicubic",
                                                align_corners=False)[0, 0].float().cpu().numpy()
        lo, hi = np.percentile(depth, 1), np.percentile(depth, 99)
        grey = np.clip((depth - lo) / max(hi - lo, 1e-6), 0, 1)
        out.append(Image.fromarray((grey * 255).astype(np.uint8)).convert("RGB"))
    del model
    return out


NEUTRAL_BACKGROUND = (128, 128, 128)


def background_canvas(image, mode):
    """Return the legacy source canvas or a solid canvas independent of source pixel values."""
    from PIL import Image
    if mode == "source":
        return image.copy()
    if mode == "neutral":
        return Image.new("RGB", image.size, NEUTRAL_BACKGROUND)
    raise Refusal('background_mode must be "source" or "neutral"')


def read_person_mask(folder, frame_index, source_size):
    """Refuse missing, unreadable or differently sized masks instead of silently cropping them."""
    from PIL import Image
    path = folder / f"person-{frame_index:05d}.png"
    try:
        with Image.open(path) as image:
            if image.size != source_size:
                raise Refusal(f"person mask frame {frame_index} has size {image.size}, expected {source_size}")
            return image.convert("L")
    except OSError as error:
        raise Refusal(f"person mask frame {frame_index} is missing or unreadable: {path}") from error


def person_mask_bounds(mask, frame_index):
    """Bounds of all foreground pixels, before cropping or resampling."""
    bounds = mask.point(lambda v: 255 if v > 127 else 0).getbbox()
    if bounds is None:
        raise Refusal(f"person mask frame {frame_index} has no foreground pixels")
    return bounds


def mask_crop_boxes(boxes, masks_dir, source_size):
    """A measured pose box is not a bound on the entire visible silhouette."""
    if masks_dir is None:
        return boxes
    return [union_box([box, person_mask_bounds(
        read_person_mask(masks_dir, i, source_size), i)]) for i, box in enumerate(boxes)]


def check_mask_inside_window(mask, frame_index, window):
    """Refuse a changed or clipped mask before the model sees its crop."""
    left, top, right, bottom = person_mask_bounds(mask, frame_index)
    x, y, w, h = window
    if left < x or top < y or right > x + w or bottom > y + h:
        raise Refusal(f"person mask frame {frame_index} extends outside its planned crop")


def prepare_control_crop(crop, size, source_foreground, background_mode, control):
    """Remove measured foreground RGB before any model-grid resampling in pose mode.

    Masking only after resizing can spread foreground RGB beyond a narrow mask.
    Depth modes deliberately use source shape; they are not pose-only protection.
    """
    from PIL import Image
    if background_mode == "neutral":
        return Image.new("RGB", size, NEUTRAL_BACKGROUND)
    if control == "pose" and source_foreground is not None:
        if source_foreground.size != crop.size:
            raise Refusal("source foreground does not match the control crop")
        crop = crop.copy()
        crop.paste((0, 0, 0), mask=source_foreground.point(lambda v: 255 if v > 127 else 0))
    return crop.resize(size, Image.LANCZOS)


def composite_character(frame, generated, mask, window, feather, background_mode, source_foreground=None):
    """Blend only generated pixels onto the chosen canvas, preserving the original frame grid."""
    from PIL import Image, ImageChops, ImageFilter
    x, y, w, h = window
    canvas = background_canvas(frame, background_mode)
    patch = generated.resize((w, h), Image.LANCZOS)
    alpha = mask.resize((w, h), Image.BILINEAR).filter(ImageFilter.GaussianBlur(feather))
    if source_foreground is not None:
        if source_foreground.size != (w, h):
            raise Refusal("source foreground does not match the composite crop")
        # Feather only outside the measured original silhouette. Downsampling
        # and blurring must not restore original source pixels inside it.
        alpha = ImageChops.lighter(alpha, source_foreground.point(lambda v: 255 if v > 127 else 0))
    canvas.paste(patch, (x, y), alpha)
    return canvas


def run(request):
    from PIL import Image, ImageChops, ImageDraw, ImageFilter

    s = {**DEFAULTS, **(request.get("settings") or {})}
    source = Path(request["source_video"])
    work = Path(request["work"])
    out = Path(request["out"])
    if s["background_mode"] not in ("source", "neutral"):
        raise Refusal('background_mode must be "source" or "neutral"')
    if s["background_mode"] == "neutral" and s["control"] != "pose":
        raise Refusal("neutral background requires pose-only control; source depth may reveal the setting")
    if s["control"] not in ("pose", "depth", "depth_pose"):
        raise Refusal('control must be "pose", "depth" or "depth_pose"')
    if s["control"] != "pose" and not request.get("depth_model_dir"):
        raise Refusal(f'control "{s["control"]}" needs depth_model_dir')
    # Refuse missing local model directories before decoding or reserving work.
    local_model_folder(request.get("model_dir"), "model_dir")
    if request.get("components_dir") is not None:
        local_model_folder(request["components_dir"], "components_dir")
    if s["control"] != "pose":
        local_model_folder(request["depth_model_dir"], "depth_model_dir")
    for key in ("source_video", "pose_track", "reference_image"):
        if not Path(request[key]).exists():
            raise Refusal(f"{key} not found: {request[key]}")
    if out.exists() or out.is_symlink():
        raise Refusal("output already exists; keep the original and derivatives and choose a new output path")
    if made_from_of(out).exists() or made_from_of(out).is_symlink():
        raise Refusal("output provenance already exists; choose a new output path")
    track = read_bound_pose(source, request["pose_track"])
    person = pick_track(track, request.get("track_id"))
    started = time.time()
    fw, fh, rate, nframes = probe(source)
    require_single_source_video(source)
    source_grid = checked_frame_grid(source, (fw, fh, rate, nframes))
    pose_frames = checked_pose_frames(track, person, source_grid)
    reserve_output_frame_folders(work)
    frames = decode(source, work / "source-frames")
    check_decoded_frames(frames, (fw, fh), nframes)
    if s["max_frames"]:
        frames = frames[: int(s["max_frames"])]
    n = len(frames)
    # Validate segmentation before any model is loaded or asked to generate.
    plan = segment_plan(n, int(s["segment_frames"]), int(s["overlap_frames"]))

    by_index = {f["i"]: f["kp"] for f in pose_frames}
    min_conf = float(s.get("min_confidence", 0.3))
    boxes = [person_box(by_index[i], min_conf, s["box_margin"]) if i in by_index else None for i in range(n)]
    if sum(b is not None for b in boxes) < n * 0.8:
        raise Refusal(f"the person is seen in only {sum(b is not None for b in boxes)} of {n} frames")
    # A frame without a box borrows its nearest neighbour's, so the region never vanishes.
    for i in range(n):
        if boxes[i] is None:
            near = min((j for j in range(n) if boxes[j]), key=lambda j: abs(j - i))
            boxes[i] = boxes[near]
    masks_dir = Path(request["person_masks"]) if request.get("person_masks") else None
    # Keep pose boxes for body-height calculations, but plan the crop from the
    # union of the pose and the actual foreground silhouette in every frame.
    crop_boxes = mask_crop_boxes(boxes, masks_dir, (fw, fh))
    windows = crop_windows(crop_boxes, fw, fh, s["pixels"], s["crop"], int(s["follow_smooth"]))
    cw, ch = windows[0][2], windows[0][3]
    gw, gh = model_grid(cw, ch, s["pixels"])
    sx, sy = gw / cw, gh / ch
    log(f"{n} frames {fw}x{fh} @ {rate}; {s['crop']} crop {cw}x{ch} -> model {gw}x{gh}")

    controls, masks, crops, source_foregrounds = [], [], [], []
    stick = max(2, int(round(4 * gw / 512)))
    for i in range(n):
        cx, cy = windows[i][0], windows[i][1]
        frame = Image.open(frames[i]).convert("RGB")
        source_foreground = None
        if masks_dir:
            person = read_person_mask(masks_dir, i, (fw, fh))
            check_mask_inside_window(person, i, windows[i])
            source_foreground = person.crop((cx, cy, cx + cw, cy + ch))
        source_foregrounds.append(source_foreground)
        crops.append(prepare_control_crop(frame.crop((cx, cy, cx + cw, cy + ch)),
                                          (gw, gh), source_foreground,
                                          s["background_mode"], s["control"]))
    depths = depth_pictures(crops, request["depth_model_dir"], s["device"]) if s["control"] != "pose" else None
    for i in range(n):
        cx, cy = windows[i][0], windows[i][1]
        crop = crops[i]
        x0, y0, x1, y1 = boxes[i]
        box = ((x0 - cx) * sx, (y0 - cy) * sy, (x1 - cx) * sx, (y1 - cy) * sy)
        mask = Image.new("L", (gw, gh), 0)
        source_foreground = source_foregrounds[i]
        if source_foreground is not None:
            person = source_foreground.resize((gw, gh), Image.BILINEAR)
            body_h = (box[3] - box[1]) / (1 + 2 * s["box_margin"])
            if i in by_index:
                body = Image.new("L", (gw, gh), 0)
                draw_skeleton_mask(ImageDraw.Draw(body), openpose_points(by_index[i], min_conf), (cx, cy),
                                   (sx, sy), max(4, int(body_h * 0.07)))
                person = ImageChops.lighter(person.point(lambda v: 255 if v > 127 else 0), body)
            grow = max(1, int(body_h * s["mask_grow"])) | 1
            mask = person.filter(ImageFilter.MaxFilter(min(grow * 2 + 1, 61)))
        else:
            ImageDraw.Draw(mask).rectangle(box, fill=255)
        control = background_canvas(crop, s["background_mode"])
        control.paste(depths[i] if depths else Image.new("RGB", (gw, gh), (0, 0, 0)), mask=mask)
        if i in by_index and s["control"] != "depth":
            opacity = float(s["pose_opacity"]) if s["control"] == "depth_pose" else 1.0
            control = pose_over(control, openpose_points(by_index[i], min_conf), (cx, cy), (sx, sy), stick, opacity)
        controls.append(control)
        masks.append(mask)
    for i in (0, n // 2, n - 1):
        controls[i].save(work / "control" / f"{i:05d}.png")

    import torch

    t0 = time.time()
    pipe = load_pipeline(request["model_dir"], s["device"], request.get("components_dir"))
    load_s = time.time() - t0
    reference = Image.open(request["reference_image"]).convert("RGB")
    made = [None] * n
    segments = []
    for k, (start, length, keep) in enumerate(plan):
        t1 = time.time()
        idx = list(range(start, start + length))
        video, mask = [], []
        for j, i in enumerate(idx):
            if j < keep and s["carry_made_frames"]:
                video.append(made[i])
                mask.append(Image.new("L", (gw, gh), 0))
            else:
                video.append(controls[i])
                mask.append(masks[i])
        result = pipe(video=video, mask=mask, reference_images=[reference], prompt=s["prompt"],
                      negative_prompt=s["negative_prompt"], height=gh, width=gw, num_frames=length,
                      num_inference_steps=int(s["steps"]), guidance_scale=float(s["guidance"]),
                      conditioning_scale=float(s["conditioning_scale"]),
                      generator=torch.Generator(device="cpu").manual_seed(int(s["seed"]) + (k if s["seed_per_segment"] else 0)),
                      output_type="pil").frames[0]
        check_model_segment(result, k, length, (gw, gh))
        for j, i in enumerate(idx):
            if j >= keep and made[i] is None:
                made[i] = result[j]
        seconds = round(time.time() - t1, 1)
        segments.append({"start": start, "frames": length, "kept": keep, "seconds": seconds})
        log(f"segment {k + 1}/{len(plan)} frames {start}..{start + length - 1} in {seconds}s")
    if any(m is None for m in made):
        raise Refusal("a frame was not made")

    outdir = work / "out-frames"
    for i in range(n):
        frame = Image.open(frames[i]).convert("RGB")
        composite_character(frame, made[i], masks[i], windows[i], s["feather"],
                            s["background_mode"], source_foregrounds[i]).save(outdir / f"{i + 1:05d}.png")
    (ow, oh, orate, oframes), max_frame_time_error_s = encode(
        outdir, rate, out, verify=lambda candidate: check_encoded_grid(
            candidate, source_grid, (fw, fh, rate, n)))
    return {"out": str(out), "frames": oframes, "source_frames": nframes, "size": [ow, oh], "rate": orate,
            "model": Path(request["model_dir"]).name, "device": s["device"], "model_grid": [gw, gh],
            "max_frame_time_error_s": max_frame_time_error_s,
            "frame_grid_tolerance_s": FRAME_GRID_TOLERANCE_S,
            "crop": {"mode": s["crop"], "size": [cw, ch], "first": list(windows[0][:2]), "last": list(windows[-1][:2])}, "segments": segments, "load_seconds": round(load_s, 1),
            "seconds": round(time.time() - started, 1),
            "settings": {k: s[k] for k in ("steps", "guidance", "seed", "pixels", "segment_frames",
                                           "overlap_frames", "box_margin", "mask_grow", "conditioning_scale", "crop",
                                           "carry_made_frames", "seed_per_segment", "control", "pose_opacity", "background_mode")},
            "region": "person silhouette" if masks_dir else "joint box",
            "source_background_composited": s["background_mode"] == "source",
            "audio_streams": 0}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--request", required=True)
    args = ap.parse_args(argv)
    try:
        result = run(json.loads(Path(args.request).read_text()))
    except Refusal as why:
        print(json.dumps({"error": str(why)}))
        return 2
    print(json.dumps({"result": result}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
