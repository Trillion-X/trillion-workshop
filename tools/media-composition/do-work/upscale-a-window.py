#!/usr/bin/env python3
"""Draw windows of recordings larger with an upscaling model, keep each made clip in Files and say, as a kept fact, whether it
looks as good as the format's row asks.

PURPOSE: a crop that must be enlarged more than a recording's pixels hold (a wide recording filling a tall frame: 1.78x) looks
soft when lanczos spreads the pixels. A model (Real-ESRGAN x2, a model_weight row) draws it at 2x, then lanczos brings it to the
frame. This runs off the cut's path: the cutter lists the windows it wants (work/upscale-wanted.json) and uses a made clip only once
its fact is kept, else it takes the largest crop that passes on its own; so no cut waits on this.

INVARIANTS
  - Reads each recording as byte ranges through the Files stream (the cutter's streams.py), only the window it is asked.
  - The made clip is the window drawn by the request's crop chain at `fps` (the frames the cut shows over that window), upscaled,
    then scaled to the frame by the request's scaler and encoded by the request's encode words; no sound (the cut reads each span's
    sound from its recording). It is kept in Files (files_road.keep_dated) whatever it measures, as every video made is kept.
  - It is judged on measures only, by picture_detail.judged with the format row's detail rule: fine detail (hf_share), blockiness,
    BRISQUE, and invented edges (the model's strong edges with no lanczos edge near them: made-up text, limbs or patterns).
  - The fact upscaled_window is written once per (recording identity, window part, fingerprint of the settings), the part and the
    settings as the cutter gave them, so the cutter finds it by the same keys; value: the made clip's identity and name, its size,
    rate and frames, every sample's measures, passes and why.

USAGE: upscale-a-window.py < WANTED.json    (the cutter's work/upscale-wanted.json)
  {"windows": [{"identity", "part", "in", "out", "fps", "crop", "size": [w, h], "samples": [{"t", "box"}], "look"}],
   "frame": {"width", "height"}, "settings": {"model": {"row"|"identity"...}, "model_identity", "scale", "dtype", "scaler",
   "encode": [ffmpeg output words], "frame"}, "device": "mps"|"cpu", "detail": {the row's detail rule with the invented-edge limits},
   "facts": {sql, database, table}, "files_stream": {...}, "work": folder}
Each window prints one line {"identity", "part", "kept": {identity, name}, "passes", "why", "seconds"}; the last line is
{"result": {...}} or {"error": "..."}.
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG, made_from_of, record_made_from  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

HERE = Path(__file__).resolve().parent
TOOLS = HERE.parents[1]
sys.path[:0] = [str(HERE), str(TOOLS / 'track-and-compare-movement' / 'do-work'), str(TOOLS / 'check-a-rendered-video' / 'do-work'),
                str(TOOLS / 'assemble-a-plan-into-a-cut' / 'do-work'), str(TOOLS / 'assemble-a-plan-into-a-cut' / 'read-data')]
import files_road  # noqa: E402
import measured_facts  # noqa: E402
import picture_detail  # noqa: E402
import upscale_worker  # noqa: E402

FACT = 'upscaled_window'


def model_of(settings, shell, device=None):
    import torch
    import rrdbnet
    path, identity = files_road.local_copy(settings['model'], shell=shell)
    if settings.get('model_identity') and identity and identity != settings['model_identity']:
        raise ValueError(f"the model row now names {identity}, not the {settings['model_identity']} the cutter asked for")
    dtype = {'float16': torch.float16, 'float32': torch.float32}[settings.get('dtype', 'float16')]
    device = device or ('mps' if torch.backends.mps.is_available() else 'cpu')
    return rrdbnet.load(path, scale=int(settings.get('scale', 2))).to(device, dtype=dtype), device, dtype


def upscale(net, device, dtype, rgb):
    """the model's picture of one frame (uint8 h x w x 3 -> uint8 2h x 2w x 3)"""
    import numpy as np
    import torch
    x = torch.from_numpy(np.ascontiguousarray(rgb.transpose(2, 0, 1))).to(device, dtype=dtype)[None] / 255.0
    with torch.no_grad():
        y = net(x).clamp_(0, 1)[0].mul_(255).round_().to(torch.uint8).permute(1, 2, 0).cpu().numpy()
    return y


def lanczos(rgb, width, height):
    import numpy as np
    from PIL import Image
    return np.asarray(Image.fromarray(rgb).resize((width, height), Image.LANCZOS))


def looked(rgb, look):
    """the picture through the window's look (an ffmpeg chain), as the cut shows it; the picture itself without one"""
    if not look:
        return rgb
    import numpy as np
    h, w = rgb.shape[:2]
    out = subprocess.run([FFMPEG, '-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}', '-i', '-', '-vf', look,
                          '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], input=rgb.tobytes(), capture_output=True, check=True).stdout
    return np.frombuffer(out, np.uint8).reshape(h, w, 3)


def draw(net, device, dtype, source, w, settings, frame, out):
    """make the window's clip at out; (frames, {frame index: (the source crop, the model's picture at the frame's size)} of the
    sampled frames, seconds spent reading, in the model and writing)"""
    import numpy as np
    cw, ch = (int(v) for v in w['size'])
    scale = int(settings.get('scale', 2))
    dur = float(w['out']) - float(w['in'])
    n = max(1, int(round(dur * float(w['fps']))))
    want = {min(n - 1, int(round(float(s['t']) * float(w['fps'])))) for s in w.get('samples') or []}
    dec = subprocess.Popen([FFMPEG, '-nostdin', '-v', 'error', '-ss', f"{float(w['in']):.4f}", '-t', f'{dur:.4f}', '-i', str(source), '-an',
                            '-vf', f"{w['crop']},fps={w['fps']}", '-frames:v', str(n), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
                           stdout=subprocess.PIPE)
    scaler = settings.get('scaler') or 'lanczos'
    enc = subprocess.Popen([FFMPEG, '-nostdin', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{cw * scale}x{ch * scale}',
                            '-r', str(w['fps']), '-i', '-', '-vf', f"scale={frame['width']}:{frame['height']}:flags={scaler},setsar=1,format=yuv420p",
                            *settings['encode'], str(out)], stdin=subprocess.PIPE)
    kept, k, took = {}, 0, {'read_s': 0.0, 'model_s': 0.0, 'write_s': 0.0}
    try:
        while k < n:
            t0 = time.time()
            raw = dec.stdout.read(cw * ch * 3)
            t1 = time.time()
            if len(raw) < cw * ch * 3:
                break
            rgb = np.frombuffer(raw, np.uint8).reshape(ch, cw, 3)
            up = upscale(net, device, dtype, rgb)
            t2 = time.time()
            if k in want:
                # the model's own picture of this very frame (before the encoder), for the invented-edge measure
                kept[k] = (rgb.copy(), lanczos(up, frame['width'], frame['height']))
            enc.stdin.write(up.tobytes())
            took['read_s'] += t1 - t0
            took['model_s'] += t2 - t1
            took['write_s'] += time.time() - t2
            k += 1
    finally:
        enc.stdin.close()
        dec.stdout.close()
        dec.wait()
        enc.wait()
    if enc.returncode or dec.returncode or k != n:
        raise RuntimeError(f'the clip of {w["identity"]} {w["part"]} was not complete '
                           f'({k} of {n} frames; decoder exit {dec.returncode}; encoder exit {enc.returncode})')
    record_the_window(out, w)
    return k, kept, {key: round(v, 1) for key, v in took.items()}


def record_the_window(out, w):
    """The encoder read its frames from a pipe, so the record ffmpeg left beside the clip names no input. It is written again, with
    the same tool and recipe, naming the recording the window was read from (its Files identity) and the window's seconds of it, so
    every reader of the clip (the cutter, the render check) knows which recording and which moment it shows. Why (Dec 17 2026): two
    windows of one recording carried "inputs": [] and were read as two recordings at their join."""
    left = json.loads(made_from_of(out).read_text(encoding='utf-8'))
    record_made_from(out, tool=left['tool'], recipe=left['recipe'], inputs=[{'identity': w['identity']}], output=left.get('output'),
                     recording=w['identity'], source_in=float(w['in']), source_out=float(w['out']), crop=w['crop'])


def judge(made, kept, w, frame, detail):
    """every sample's measures of the made clip (its own encoded pictures, with the window's look) and its verdict"""
    W, H = frame['width'], frame['height']
    values, samples = [], []
    look = f",{w['look']}" if w.get('look') else ''
    for s in w.get('samples') or []:
        k = min(kept, key=lambda i: abs(i - float(s['t']) * float(w['fps']))) if kept else None
        if k is None:
            continue
        t = k / float(w['fps'])
        # detail and BRISQUE on what the cut shows (the encoded clip with the window's look); invented edges on the model's own
        # picture of the same frame against lanczos of the same crop, both through the look as the cut shows them, so no seek,
        # encoder or contrast difference is counted as invented (Dec 3 2026: ungraded log footage left v18's foliage with no
        # lanczos edges over the weak line, and 07b read 0.0073; graded, as the limits were measured, it reads 0.0007-0.0012)
        shown = picture_detail.frames(made, [t], f'null{look}', W, H, colour=True)[0]
        crop, drawn = kept[k]
        v = {**picture_detail.measure(shown, s['box'], float(detail.get('band_from', 0.6)), detail.get('brisque_max') is not None),
             **picture_detail.invented(looked(drawn, w.get('look')), looked(lanczos(crop, W, H), w.get('look')))}
        values.append(v)
        samples.append({'t': round(t, 3), 'box': s['box'], **v})
    if not values:
        return False, 'no sample of the window was drawn', samples
    ok, why = picture_detail.judged(values, detail)
    return ok, why, samples


def make_windows(req, lease):
    work = Path(req['work'])
    work.mkdir(parents=True, exist_ok=True)
    shell = (req.get('files_stream') or {}).get('shell')
    settings, frame, detail = req['settings'], req['frame'], req['detail']
    fp = measured_facts.fingerprint(settings)
    windows = req.get('windows') or []
    facts = req.get('facts')
    have = set()
    if facts:
        have = {(r['identity'], r['part']) for r in measured_facts.read_rows(facts, [w['identity'] for w in windows])
                if r.get('fact') == FACT and r.get('fingerprint') == fp}
    todo = [w for w in windows if (w['identity'], w['part']) not in have]
    made_rows, said = [], []
    if todo:
        import streams
        net, device, dtype = model_of(settings, shell, req.get('device'))
        urls = streams.urls_for(req, sorted({w['identity'] for w in todo}))
        call = [shell, 'run-an-engine-operation'] if shell else None
        for w in todo:
            t0 = time.time()
            out = lease.output(w, fp)
            frames_made, kept, took = draw(net, device, dtype, urls[w['identity']], w, settings, frame, out)
            ok, why, samples = judge(out, kept, w, frame, detail)
            original = f"upscaled-{w['identity'][3:11]}-{float(w['in']):.3f}-{float(w['out']):.3f}.mp4"
            got = files_road.keep_dated(call, str(out), original, 'video/mp4') if call else None
            if not got:
                raise RuntimeError(f'the clip made for {w["identity"]} {w["part"]} was not kept in Files')
            value = {'identity': got[0], 'name': got[1], 'size': [frame['width'], frame['height']], 'fps': w['fps'], 'frames': frames_made,
                     'seconds': round(float(w['out']) - float(w['in']), 4), 'passes': ok, 'why': why, 'samples': samples,
                     'made_in_s': round(time.time() - t0, 1), 'took': took}
            made_rows.append({'identity': w['identity'], 'fact': FACT, 'part': w['part'], 'fingerprint': fp, 'value': value,
                              'measured_by': {'tool': 'tool:media-composition', 'script': 'upscale-a-window.py'}})
            said.append({'identity': w['identity'], 'part': w['part'], 'kept': {'identity': got[0], 'name': got[1]}, 'passes': ok, 'why': why,
                         'seconds': value['made_in_s'], 'took': took, 'frames': frames_made})
            print(json.dumps(said[-1]), flush=True)
            if facts:
                measured_facts.write_rows(facts, made_rows[-1:])
    print(json.dumps({'result': {'made': len(said), 'already_kept': len(windows) - len(todo), 'windows': said}}))
    return 0


def main():
    req = json.load(sys.stdin)
    with upscale_worker.own_worker(req) as lease:
        return make_windows(req, lease)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as e:  # a refusal of any kind is said, never a stack
        print(json.dumps({'error': str(e)}))
        sys.exit(1)
