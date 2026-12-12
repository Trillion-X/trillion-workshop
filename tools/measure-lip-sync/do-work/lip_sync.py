"""Measures whether a person's voice and mouth belong together in a stretch of video, with SyncNet (see syncnet_model.py).

usage: python3 -I lip_sync.py < request.json     (one JSON value on stdout; every request key is below)

A request names a stretch of a picture and the sound to measure against it:
  { "video": { "identity": "1f:..."  | "file": "/path/clip.mp4", "start": 22.3, "end": 30.3 },
    "audio": optional { "identity": "1f:...", "start": s } | { "file": "/path/take.wav", "start": s }  (its sound from `start`, for the
              video's `end - start`; without it, the video's own sound, which is the sound of a rendered piece)
    "audio_shift_ms": optional, the sound is read this much LATER (+) or earlier (-) than the picture, from the real sound around the stretch
    "rule": { "max_offset_ms": 80, "min_confidence": 3.0, "min_face_fraction": 0.8, "min_face_px": optional, "min_face_px_for_confidence": optional }   read by the caller from its rows;
              a face shorter than min_face_px (median over the stretch, in the picture's pixels) is too small to judge a mouth: verdict not_applicable;
              under min_face_px_for_confidence the confidence floor is not applied (a small face scores low with its own voice) and the offset alone judges
    "stream": { "base": "http://127.0.0.1:PORT/ROUTE/" }   the Files stream (live-namespace files-stream.mjs) an identity is read through }
Answer: { "verdict": "pass" | "fail" | "cannot_measure", "reasons": [...], "offset_ms", "confidence", "distance",
          "per_second": [{ "second", "confidence" }], "faces_found_fraction", "seconds", "took_seconds", "stream_bytes_read" }
  offset_ms  positive: the sound that fits the mouth is heard that much LATER than the picture shows it (the sound is late);
             negative: the sound comes early. Found at 10 ms steps within +-600 ms.
  confidence SyncNet's LSE-C: the median over the tried offsets of the mean embedding distance, less its least (LSE-D, `distance`).
             Above about 3 the voice and the mouth belong together; near 0, nothing in the sound fits this mouth.

A face is found by SCRFD (insightface buffalo_l, the same detector know-who.py uses), tracked, and cropped as SyncNet's published
pipeline crops (crop scale 0.4, 224 x 224). The video is read at 25 pictures a second and its sound at 16 kHz.
"""
import contextlib
import json
import math
import os
import select
import subprocess
import sys
import time
import urllib.request

import numpy as np
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mfcc import mfcc  # noqa: E402

WEIGHTS = os.path.expanduser('~/.cache/syncnet/syncnet_v2.model')
WEIGHTS_B3 = '118ac8636db7cb7434e3c34b9947f6b228770e2b50b08e5c39416b4b0d9fc3a8'
WEIGHTS_URL = 'https://www.robots.ox.ac.uk/~vgg/software/lipsync/data/syncnet_v2.model'
FPS, RATE, SIZE, CROP_SCALE = 25, 16000, 224, 0.4
SHIFT_STEPS = 60          # +-600 ms at 10 ms
GRID_STEP = 4             # SyncNet's own offsets are whole pictures: 4 sound steps


class Refusal(Exception):
    pass


def device_for(name=None):
    import torch
    if name:
        return name
    return 'cpu'      # SyncNet max_pool3d has no MPS kernel (torch 2.8)


def weights_path():
    import blake3
    if not os.path.exists(WEIGHTS):
        os.makedirs(os.path.dirname(WEIGHTS), exist_ok=True)
        urllib.request.urlretrieve(WEIGHTS_URL, WEIGHTS)
    with open(WEIGHTS, 'rb') as f:
        if blake3.blake3(f.read()).hexdigest() != WEIGHTS_B3:
            raise Refusal('the SyncNet weights at %s are not the published syncnet_v2.model' % WEIGHTS)
    return WEIGHTS


def load_model(device):
    import torch
    from syncnet_model import S
    model = S()
    model.load_state_dict(torch.load(weights_path(), map_location='cpu', weights_only=True))
    return model.to(device).eval()


# ---- reading the picture and the sound -------------------------------------------------------------------------------

def _ffmpeg_in(source, start, length):
    return ['-ss', '%.3f' % max(0.0, start), '-i', source, '-t', '%.3f' % length]


def read_sound(source, start, length):
    """16 kHz mono 16-bit samples of `length` seconds from `start` (zeros before the start of the sound)."""
    lead = max(0.0, -start)
    command = [FFMPEG, '-v', 'error', *_ffmpeg_in(source, start, length - lead), '-vn', '-ac', '1', '-ar', str(RATE),
               '-f', 's16le', '-']
    out = subprocess.run(command, capture_output=True)
    if out.returncode:
        raise Refusal('ffmpeg could not read the sound: ' + out.stderr.decode()[-300:])
    samples = np.frombuffer(out.stdout, dtype='<i2')
    if samples.size < RATE // 2:
        raise Refusal('no sound was read from %s at %.2f s (a spent read budget, or a recording with no sound)' % (source.rsplit('/', 2)[-1][:24], start))
    return np.concatenate([np.zeros(int(lead * RATE), dtype='<i2'), samples])


def probe_size(source):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
                          '-of', 'csv=p=0', source], capture_output=True, text=True)
    try:
        width, height = [int(x) for x in out.stdout.strip().split(',')[:2]]
    except ValueError:
        raise Refusal('ffprobe could not read the picture: ' + out.stderr[-300:])
    return width, height


def read_frames(source, start, length, widest=1920):
    """Yields BGR pictures (25 a second) of `length` seconds from `start`, no wider than `widest`."""
    width, height = probe_size(source)
    if width > widest:
        height, width = int(round(height * widest / width / 2)) * 2, widest
    command = [FFMPEG, '-v', 'error', *_ffmpeg_in(source, start, length), '-an', '-vf', 'fps=%d,scale=%d:%d' % (FPS, width, height),
               '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-']
    process = subprocess.Popen(command, stdout=subprocess.PIPE)
    size = width * height * 3
    while True:
        raw = process.stdout.read(size)
        if len(raw) < size:
            break
        yield np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3)
    process.stdout.close()
    process.wait()


# ---- the face --------------------------------------------------------------------------------------------------------

def detector():
    """The face finder the Workshop already has (run-on-a-persons-computer/know-who.py: SCRFD from insightface's buffalo_l through
    onnxruntime and cv2 alone), loaded from that file so there is one finder."""
    import importlib.util
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'run-on-a-persons-computer', 'know-who.py')
    if not os.path.exists(path):      # this file run outside the Workshop (a test copy): the placed Workshop's finder
        with open(os.path.expanduser('~/.config/workshop/place')) as f:
            path = os.path.join(f.read().strip(), 'tools', 'run-on-a-persons-computer', 'know-who.py')
    spec = importlib.util.spec_from_file_location('know_who', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.Faces(os.environ.get('FACE_MODELS', '~/.insightface/models/buffalo_l'))


def medfilt(values, kernel):
    from scipy.signal import medfilt as _m
    return _m(values, kernel_size=kernel)


def face_crops(frames, app):
    """(crops (N, 224, 224, 3) BGR, fraction of pictures a face was found in). The track of the largest face, gaps filled, smoothed."""
    boxes, shape = [], None
    for frame in frames:
        shape = frame.shape
        found = app.found(frame, 0.5)
        if found:
            best = max(found, key=lambda f: (f[0][2] - f[0][0]) * (f[0][3] - f[0][1]))
            boxes.append([float(v) for v in best[0]])
        else:
            boxes.append(None)
    seen = [i for i, b in enumerate(boxes) if b is not None]
    if not boxes or not seen:
        return None, 0.0, 0
    frames_n = len(boxes)
    table = np.array([boxes[i] for i in seen])
    filled = np.stack([np.interp(np.arange(frames_n), seen, table[:, k]) for k in range(4)], 1)
    return filled, len(seen) / frames_n, frames_n


def crop_all(frames, track):
    """The published SyncNet crop of each picture: a square 2.8 half-sizes wide, centred a little below the box."""
    track = np.asarray(track)
    xs, ys = (track[:, 0] + track[:, 2]) / 2, (track[:, 1] + track[:, 3]) / 2
    ss = np.maximum(track[:, 3] - track[:, 1], track[:, 2] - track[:, 0]) / 2
    k = 13 if len(ss) >= 13 else 1
    xs, ys, ss = (medfilt(v, k) if k > 1 else v for v in (xs, ys, ss))
    import cv2
    out = []
    for frame, mx, my, bs in zip(frames, xs, ys, ss):
        pad = int(bs * (1 + 2 * CROP_SCALE))
        padded = np.pad(frame, ((pad, pad), (pad, pad), (0, 0)), 'constant', constant_values=110)
        my, mx = my + pad, mx + pad
        face = padded[int(my - bs):int(my + bs * (1 + 2 * CROP_SCALE)), int(mx - bs * (1 + CROP_SCALE)):int(mx + bs * (1 + CROP_SCALE))]
        out.append(cv2.resize(face, (SIZE, SIZE)))
    return np.stack(out)


# ---- the measure -----------------------------------------------------------------------------------------------------

def embed_video(model, crops, device, batch=24):
    import torch
    x = torch.from_numpy(crops.astype(np.float32)).permute(3, 0, 1, 2).unsqueeze(0)      # 1 x 3 x T x H x W
    out = []
    with torch.no_grad():
        for i in range(0, len(crops) - 4, batch):
            window = torch.cat([x[:, :, f:f + 5] for f in range(i, min(len(crops) - 4, i + batch))], 0)
            out.append(model.forward_lip(window.to(device)).cpu())
    return torch.cat(out, 0).numpy()


def embed_sound(model, samples, device, batch=96):
    import torch
    cep = mfcc(samples).T.astype(np.float32)                                                # 13 x steps
    starts = list(range(0, cep.shape[1] - 19))
    out = []
    with torch.no_grad():
        for i in range(0, len(starts), batch):
            window = np.stack([cep[None, :, s:s + 20] for s in starts[i:i + batch]])
            out.append(model.forward_aud(torch.from_numpy(window).to(device)).cpu())
    return torch.cat(out, 0).numpy()


def score(video_embeddings, sound_embeddings, steps=SHIFT_STEPS):
    """offset_ms, confidence, distance, per-picture confidences, from the picture embeddings and the sound embeddings (one per 10 ms)."""
    nv, na = len(video_embeddings), len(sound_embeddings)
    shifts = list(range(-steps, steps + 1))
    mean_dist, per_frame = {}, {}
    for s in shifts:
        frames = [f for f in range(nv) if 0 <= 4 * f + s < na]
        if len(frames) < max(10, nv // 2):
            continue
        index = np.array(frames)
        d = np.linalg.norm(video_embeddings[index] - sound_embeddings[4 * index + s], axis=1)
        mean_dist[s], per_frame[s] = float(d.mean()), (index, d)
    if not mean_dist:
        return None
    best = min(mean_dist, key=mean_dist.get)
    grid = [mean_dist[s] for s in mean_dist if s % GRID_STEP == 0]
    median = float(np.median(grid))
    index, d = per_frame[best]
    frame_conf = np.full(nv, np.nan)
    frame_conf[index] = median - d
    return {'offset_ms': best * 10, 'confidence': median - mean_dist[best], 'distance': mean_dist[best], 'median_distance': median,
            'frame_confidence': frame_conf}


def per_second(frame_conf):
    smooth = frame_conf.copy()
    ok = ~np.isnan(frame_conf)
    if ok.sum() >= 9:
        smooth[ok] = medfilt(frame_conf[ok], 9)
    out = []
    for second in range(int(math.ceil(len(frame_conf) / FPS))):
        chunk = smooth[second * FPS:(second + 1) * FPS]
        chunk = chunk[~np.isnan(chunk)]
        out.append({'second': second, 'confidence': round(float(chunk.mean()), 3) if len(chunk) else None})
    return out


def judge(m, rule, faces_fraction, seconds, height=None):
    reasons = []
    if faces_fraction < rule.get('min_face_fraction', 0.8):
        return 'cannot_measure', ['a face was found in %.0f%% of the pictures (needs %.0f%%)' % (
            100 * faces_fraction, 100 * rule.get('min_face_fraction', 0.8))]
    if m is None:
        return 'cannot_measure', ['the stretch is too short to measure (%.1f s)' % seconds]
    if abs(m['offset_ms']) > rule['max_offset_ms']:
        reasons.append('the sound that fits the mouth is %+d ms from the picture (at most %d ms)' % (m['offset_ms'], rule['max_offset_ms']))
    small = height is not None and height < rule.get('min_face_px_for_confidence', 0)
    if m['confidence'] < rule['min_confidence'] and not small:   # a small face scores low with its own voice (calibration, Dec 3 2026): its offset judges it
        reasons.append('confidence %.2f is under %.2f: the sound does not fit this mouth' % (m['confidence'], rule['min_confidence']))
    return ('fail' if reasons else 'pass'), reasons


def source_of(spec, stream):
    if spec.get('file'):
        return spec['file']
    if spec.get('identity'):
        if not stream or not stream.get('base'):
            raise Refusal('an identity is read through the Files stream: give stream.base')
        return stream['base'] + spec['identity'] + ('/audio' if spec.get('sound_only') else '')
    raise Refusal('name a file or an identity')


@contextlib.contextmanager
def files_stream(identities, options=None):
    """The Files stream (live-namespace files-stream.mjs, the placed Workshop's copy: the stream refuses any other) started for these
    identities with a read budget, as {base, read_bytes()}; ended when the block ends. options: caller, read_cap_bytes (default 150 MB),
    run (the exact released workflow binding), waitSeconds, runner (a test's stand-in)."""
    options = options or {}
    # a label is a lead's to release: a caller that names none is refused, never given one of this tool's own
    if not options.get('caller'):
        raise Refusal('caller_not_named: options.caller is needed; a lead releases the label it reads under')
    runner = options.get('runner')
    if not runner:
        with open(os.path.expanduser('~/.config/workshop/place')) as f:
            runner = os.path.join(f.read().strip(), 'tools', 'live-namespace', 'do-work', 'files-stream.mjs')
    process = subprocess.Popen(['node', runner], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        process.stdin.write(json.dumps({'identities': list(dict.fromkeys(identities)), 'caller': options['caller'],
                                        'read_cap_bytes': int(options.get('read_cap_bytes', 150_000_000)),
                                        'waitSeconds': options.get('waitSeconds', 120),
                                        **({'run': options['run']} if options.get('run') else {})}) + '\n')
        process.stdin.flush()
        if not select.select([process.stdout], [], [], 90)[0]:
            raise Refusal('the Files stream did not start in 90 s')
        base = process.stdout.readline().strip()
        if not (base.startswith('http://127.0.0.1:') and base.endswith('/')):
            raise Refusal('the Files stream did not give its address: %r' % base[:200])
        yield {'base': base}
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()


def stream_total(stream):
    """bytes read from Files for the stream's caller so far, or None"""
    status = stream_bytes(stream)
    callers = (status or {}).get('callers') or {}
    return sum(c.get('read_bytes', 0) for c in callers.values()) if status else None


def stream_bytes(stream):
    try:
        with urllib.request.urlopen(stream['base'] + 'status', timeout=5) as r:
            return json.load(r)
    except Exception:
        return None


def measure(request, app=None, model=None, device=None):
    began = time.time()
    video = request['video']
    rule = request.get('rule') or {}
    for key in ('max_offset_ms', 'min_confidence'):
        if key not in rule:
            raise Refusal('rule.%s is read from the person\'s rows by the caller and is required' % key)
    stream = request.get('stream')
    length = float(video['end']) - float(video['start'])
    if length < 2.0:
        raise Refusal('a stretch under 2 s cannot be measured')
    device = device_for(device)
    model = model or load_model(device)
    app = app or detector()
    before = stream_bytes(stream) if stream else None
    pictures = list(read_frames(source_of(video, stream), float(video['start']), length))
    track, fraction, n = face_crops(pictures, app)
    audio_spec = request.get('audio')
    shift = float(request.get('audio_shift_ms', 0)) / 1000.0
    if audio_spec:
        sound_source, sound_start = source_of({**audio_spec, 'sound_only': bool(audio_spec.get('identity'))}, stream), float(audio_spec['start'])
    else:
        sound_source = source_of({**video, 'sound_only': bool(video.get('identity'))}, stream)
        sound_start = float(video['start'])
    samples = read_sound(sound_source, sound_start - shift, length)
    result = {'seconds': round(n / FPS, 2), 'faces_found_fraction': round(fraction, 3), 'device': device, 'rule': rule}
    measured = None
    height = float(np.median(track[:, 3] - track[:, 1])) if track is not None else None
    if height is not None:
        result['face_height_px'] = round(height, 1)
    if height is not None and fraction >= rule.get('min_face_fraction', 0.8) and height < rule.get('min_face_px', 0):
        result.update({'verdict': 'not_applicable', 'reasons': ['the face is %.0f px tall in the picture (at least %g px to judge a mouth)' % (height, rule['min_face_px'])],
                       'took_seconds': round(time.time() - began, 1)})
        return result
    if track is not None and fraction >= rule.get('min_face_fraction', 0.8):
        crops = crop_all(pictures, track)
        measured = score(embed_video(model, crops, device), embed_sound(model, samples, device))
    verdict, reasons = judge(measured, rule, fraction, n / FPS, height)
    if verdict == 'pass' and measured and height is not None and height < rule.get('min_face_px_for_confidence', 0) and measured['confidence'] < rule['min_confidence']:
        result['judged_by'] = 'offset only: the face is %.0f px tall, and confidence is judged from %g px' % (height, rule['min_face_px_for_confidence'])
    result.update({'verdict': verdict, 'reasons': reasons})
    if measured:
        result.update({'offset_ms': measured['offset_ms'], 'confidence': round(measured['confidence'], 3),
                       'distance': round(measured['distance'], 3), 'per_second': per_second(measured['frame_confidence'])})
    after = stream_bytes(stream) if stream else None
    if before is not None and after is not None:
        who = next(iter(after.get('callers', {})), None)
        read = lambda s: (s.get('callers', {}).get(who) or {}).get('read_bytes', 0)
        result['stream_bytes_read'] = read(after) - read(before)
    result['took_seconds'] = round(time.time() - began, 1)
    return result


def main():
    try:
        request = json.load(sys.stdin)
        identities = [x['identity'] for x in (request.get('video'), request.get('audio')) if x and x.get('identity')]
        if identities and not (request.get('stream') or {}).get('base'):
            with files_stream(identities, request.get('stream')) as stream:
                answer = measure({**request, 'stream': stream})
                answer['files'] = {'read_bytes': stream_total(stream)}
        else:
            answer = measure(request)
        print(json.dumps(answer))
    except Refusal as e:
        print(json.dumps({'error': str(e)}))
        sys.exit(2)


if __name__ == '__main__':
    main()
