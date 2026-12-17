#!/usr/bin/env python3
"""
blur-faces-not-agreed.py: make a copy of a video in which every face is blurred except the faces of the people who
agreed to be filmed, and every word said by anyone else is silenced. The original is never changed. As with faces,
anyone not shown to have agreed is hidden: without agreed voices every word is silenced, and a video with no speech
keeps its sound as it is.

Faces are found in every frame with YuNet (OpenCV Zoo, MIT) and recognized with SFace (OpenCV Zoo, Apache 2.0), both
ONNX through onnxruntime, so the container needs no OpenCV. A face is kept only when it matches one of the agreed
pictures closely enough (cosine similarity at least `match`, 0.363 by default, the SFace threshold); anything less is
blurred, so an unknown or uncertain face is never shown. Every detected face needs a fresh match in that frame; a prior match never authorizes another face at the same
position. A tracked face without a fresh detection stays blurred at its last position for a few frames.

People are found in every frame too, by their bodies and not their faces: yolo11n (Ultralytics release v8.3.0, COCO class 0,
the detector the framing step's movement_reader reads; ONNX through onnxruntime, pinned as yolo11n-person-model). Every
person box with no agreed face inside it is blurred whole, so a person turned away, hooded or too far for a face is hidden
too, and a person missed for a frame stays blurred where last seen for a few frames. An agreed face stays shown even where
another person's box covers it. A frame larger than 1280 pixels is also searched in 1280-pixel windows (blur-detection.json
person_tile) so a far person is found. A person the detector still misses is not covered; use the existing person masks or
reviewed unknown spans for that.

Voices are told apart with the CAM++ voice model the container already holds (find-recurring-voices.py): speech
(webrtcvad) is compared with the agreed recordings in 1.5 s windows every half second, and each half second whose
windows do not all match one of them (cosine below `voice_match`, 0.5 by default) is silenced; speech too short to
judge (under a second) is silenced too. Mono/stereo channels are analyzed separately so opposite polarity cannot
cancel speech before that decision, and only each channel's rejected samples are silenced. This does not separate
people who overlap within one channel. Each agreed reference still represents one caller-supplied agreed speaker.

Reads the tool's input as one JSON object on stdin:
  video          the video, as the local path the container was given
  agreed         pictures of the people who agreed, as local paths (each picture's largest face is theirs)
  agreed_voices  optional recordings of each person who agreed speaking, as local paths; with none, all speech is silenced
  voice_match    optional cosine similarity a stretch of speech must reach to be kept
  match          optional cosine similarity a face must reach to be kept
  person_tracks  optional [{result, mask}]: the existing selected-object tracker's bound result.json and mask.mkv;
                 every supplied mask is blurred in full, regardless of face recognition. Missing/empty masks or a
                 different source, frame grid or geometry are refused before writing output. This grants no consent.
  out, models    optional, for running it by hand: where to write the copy and { detector, recognizer, people, voice } model paths
Writes the copy to OUT (the tool's output) unless `out` says otherwise.
Prints one JSON line, { result: { frames, seconds, width, height, faces, blurred, kept, people_blurred_frames,
agreed_faces, pictures_without_a_face, agreed_voices, silenced, silenced_seconds, video_bytes } }, which the tool keeps as its result.

--picture: one still picture in (`picture` in place of `video`), the same picture out (main_picture).
--frames: live frames, one picture input per line of stdin and one answer per line of stdout, with the models loaded once
(main_frames); a frame that fails answers { error } alone and is never passed on unblurred.
"""
import importlib.util
import json
import math
import os
import subprocess
import sys
import tempfile
import time
from fractions import Fraction
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageFilter
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG, IDENTITY, identity_of_file_bytes, record_made_from, made_from_of  # noqa: E402

ort.set_default_logger_severity(3)

SIDE = 640                       # YuNet 2023mar takes a fixed 640x640 picture
STRIDES = (8, 16, 32)
DETECTION = json.loads(Path(__file__).with_name('blur-detection.json').read_text(encoding='utf-8'))  # score, tile, stride
NMS_IOU = 0.3
SAME_FACE_IOU = 0.6              # boxes overlapping this much are one face (two faces 8 px apart on a 40 px box cannot be two people)
KEEP_BLURRED_FRAMES = 6          # frames a face stays blurred after it was last seen
# The row's output, found from this file: /opt/media-composition/out/blurred.mp4 in a run (the run's folder stands for /opt for the
# output the row declares, and a program reaches the same folder from its own file, not by the literal path).
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'out', 'blurred.mp4')
# The models sit beside the tools folder (the run's /opt/models/faces, which a program reaches from its own file, not by the path itself).
MODEL_FOLDER = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'models', 'faces')
PICTURE_OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'out', 'blurred.jpg')  # the still-picture row's output
MODELS = {'detector': os.path.join(MODEL_FOLDER, 'face_detection_yunet_2023mar.onnx'), 'recognizer': os.path.join(MODEL_FOLDER, 'face_recognition_sface_2021dec.onnx'),
          'people': os.path.join(MODEL_FOLDER, 'yolo11n.onnx')}
PERSON_NMS = 0.5                 # person boxes overlapping this much are one person
TEMPLATE = np.array([[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]], dtype=np.float64)


class Faces:
    def __init__(self, detector, recognizer):
        self.detector = ort.InferenceSession(detector, providers=['CPUExecutionProvider'])
        self.recognizer = ort.InferenceSession(recognizer, providers=['CPUExecutionProvider'])
        self.score, self.tile, self.stride = DETECTION['score'], DETECTION['tile'], DETECTION['stride']
        self.grids = {}
        for stride in STRIDES:
            cells = SIDE // stride
            rows, cols = np.divmod(np.arange(cells * cells), cells)
            self.grids[stride] = (cols.astype(np.float32), rows.astype(np.float32))

    def find(self, rgb):
        """Faces in an RGB picture (H, W, 3 uint8): rows of [x1, y1, x2, y2, score, 10 landmark coordinates]. The whole picture
        is searched, then every tile x tile window of it at its own size, so a small face is found where one scaled picture misses it."""
        height, width = rgb.shape[:2]
        found = [self.detect(rgb)]
        if max(height, width) > self.tile:
            for top in starts(height, self.tile, self.stride):
                for left in starts(width, self.tile, self.stride):
                    part = self.detect(rgb[top:top + self.tile, left:left + self.tile])
                    part[:, [0, 2] + list(range(5, 15, 2))] += left
                    part[:, [1, 3] + list(range(6, 15, 2))] += top
                    found.append(part)
        faces = np.concatenate(found)
        if not len(faces):
            return faces
        faces = faces[nms(faces[:, :4], faces[:, 4], NMS_IOU, landmarks=faces[:, 5:15])]
        return faces

    def detect(self, rgb):
        """Faces in one picture, in its own coordinates (the same rows as find)."""
        height, width = rgb.shape[:2]
        scale = SIDE / max(height, width)
        shown = np.asarray(Image.fromarray(rgb).resize((max(1, round(width * scale)), max(1, round(height * scale))), Image.BILINEAR))
        board = np.zeros((SIDE, SIDE, 3), dtype=np.float32)
        board[:shown.shape[0], :shown.shape[1]] = shown[:, :, ::-1]  # the model reads BGR, 0..255
        out = dict(zip([o.name for o in self.detector.get_outputs()], self.detector.run(None, {'input': board.transpose(2, 0, 1)[None]})))
        found = []
        for stride in STRIDES:
            cols, rows = self.grids[stride]
            score = np.sqrt(np.clip(out[f'cls_{stride}'][0, :, 0], 0, 1) * np.clip(out[f'obj_{stride}'][0, :, 0], 0, 1))
            pick = score >= self.score
            if not pick.any():
                continue
            box, kps = out[f'bbox_{stride}'][0][pick], out[f'kps_{stride}'][0][pick]
            cx, cy = (cols[pick] + box[:, 0]) * stride, (rows[pick] + box[:, 1]) * stride
            w, h = np.exp(box[:, 2]) * stride, np.exp(box[:, 3]) * stride
            marks = np.empty_like(kps)
            marks[:, 0::2] = (kps[:, 0::2] + cols[pick][:, None]) * stride
            marks[:, 1::2] = (kps[:, 1::2] + rows[pick][:, None]) * stride
            found.append(np.column_stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, score[pick], marks]))
        if not found:
            return np.zeros((0, 15), dtype=np.float32)
        faces = np.concatenate(found)
        faces[:, :4] /= scale
        faces[:, 5:] /= scale
        return faces

    def print_of(self, rgb, face):
        """The face's 128-number print, its length 1, from the picture aligned to SFace's template by its landmarks."""
        landmarks = face[5:15].reshape(5, 2).astype(np.float64)
        matrix = similarity(landmarks, TEMPLATE)
        inverse = np.linalg.inv(np.vstack([matrix, [0, 0, 1]]))[:2]
        aligned = Image.fromarray(rgb).transform((112, 112), Image.AFFINE, tuple(inverse.flatten()), resample=Image.BILINEAR)
        blob = np.asarray(aligned, dtype=np.float32).transpose(2, 0, 1)[None]  # SFace reads RGB, 0..255
        vector = self.recognizer.run(None, {'data': blob})[0][0]
        return vector / (np.linalg.norm(vector) or 1.0)


class People:
    """Every person in a picture, found or not found by their face: yolo11n (Ultralytics release v8.3.0, COCO class 0, the detector the
    framing step's movement_reader reads) through onnxruntime. A person turned away, hooded or too far for a face is still a person,
    so every person box without an agreed face in it is blurred whole (people_to_blur)."""
    def __init__(self, model):
        self.session = ort.InferenceSession(model, providers=['CPUExecutionProvider'])
        self.input = self.session.get_inputs()[0].name
        self.score = DETECTION['person_score']

    def find(self, rgb):
        """Person boxes in an RGB picture (H, W, 3 uint8): rows of [x1, y1, x2, y2, score], in the picture's own pixels. The whole
        picture is searched, then every tile window of it magnified to the model's size, so a far person too small in one scaled
        picture is found."""
        height, width = rgb.shape[:2]
        found = [self.detect(rgb)]
        tile = DETECTION['person_tile']
        if max(height, width) > tile:
            for top in starts(height, tile, tile // 2):
                for left in starts(width, tile, tile // 2):
                    part = self.detect(rgb[top:top + tile, left:left + tile])
                    part[:, [0, 2]] += left
                    part[:, [1, 3]] += top
                    found.append(part)
        people = np.concatenate(found)
        return people[nms(people[:, :4], people[:, 4], PERSON_NMS)] if len(people) else people

    def detect(self, rgb):
        """Person boxes in one picture, in its own coordinates (the rows of find)."""
        height, width = rgb.shape[:2]
        scale = SIDE / max(height, width)
        wide, high = max(1, round(width * scale)), max(1, round(height * scale))
        board = np.full((SIDE, SIDE, 3), 114, dtype=np.float32)  # the model's own grey letterbox
        board[:high, :wide] = np.asarray(Image.fromarray(rgb).resize((wide, high), Image.BILINEAR)) / 255.0
        found = self.session.run(None, {self.input: board.transpose(2, 0, 1)[None]})[0][0]  # (4 + 80 classes, 8400 cells)
        score = found[4]  # class 0, person
        pick = score >= self.score
        if not pick.any():
            return np.zeros((0, 5), dtype=np.float32)
        cx, cy, w, h = found[0][pick], found[1][pick], found[2][pick], found[3][pick]
        boxes = np.column_stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2]) / scale
        boxes[:, [0, 2]] = boxes[:, [0, 2]].clip(0, width)
        boxes[:, [1, 3]] = boxes[:, [1, 3]].clip(0, height)
        return np.column_stack([boxes, score[pick]])


def people_to_blur(people, kept_faces):
    """The person boxes to blur: each one with no agreed face's centre inside it. An agreed face is shown; its person is shown with it."""
    centres = [((face[0] + face[2]) / 2, (face[1] + face[3]) / 2) for face in kept_faces]
    return [p[:4] for p in people if not any(p[0] <= x <= p[2] and p[1] <= y <= p[3] for x, y in centres)]


def starts(length, size, stride):
    """Window starts covering 0..length: every stride, and the last window flush with the far edge."""
    if length <= size:
        return [0]
    found = list(range(0, length - size, stride)) + [length - size]
    return found


def nms(boxes, scores, threshold, landmarks=None):
    """One face, one decision: drop each candidate that is the same face as a higher-scoring one.

    A candidate is the same face when its box overlaps the winner's by more than SAME_FACE_IOU: YuNet's neighbouring
    candidates and the whole-frame and tile passes never agree to the last bit, so a duplicate of a face is never
    landmark-for-landmark equal to its winner, and each one kept would be recognized again and could blur an agreed face
    on the frames it failed to match. Below that overlap two boxes may be two people side by side, and both are kept.
    Between NMS_IOU and SAME_FACE_IOU a candidate is still dropped when the winner proves the same recognition input (exact
    finite landmark equality, as SFace's alignment uses only the five landmarks) and its box contains the candidate's,
    preserving the candidate's entire padded blur. Calls without landmarks use box overlap against NMS_IOU alone.
    """
    order = scores.argsort()[::-1]
    keep = []
    while order.size:
        first = order[0]
        keep.append(first)
        rest = order[1:]
        x1 = np.maximum(boxes[first, 0], boxes[rest, 0])
        y1 = np.maximum(boxes[first, 1], boxes[rest, 1])
        x2 = np.minimum(boxes[first, 2], boxes[rest, 2])
        y2 = np.minimum(boxes[first, 3], boxes[rest, 3])
        inter = np.clip(x2 - x1, 0, None) * np.clip(y2 - y1, 0, None)
        area = lambda b: (b[..., 2] - b[..., 0]) * (b[..., 3] - b[..., 1])
        overlap = inter / (area(boxes[first]) + area(boxes[rest]) - inter + 1e-9)
        retain = overlap <= threshold
        if landmarks is not None:
            finite = np.isfinite(landmarks[first]).all() & np.isfinite(landmarks[rest]).all(axis=1)
            same_alignment = finite & (landmarks[rest] == landmarks[first]).all(axis=1)
            covered = ((boxes[rest, :2] >= boxes[first, :2]).all(axis=1)
                       & (boxes[rest, 2:] <= boxes[first, 2:]).all(axis=1))
            # A candidate whose alignment cannot be computed is never evidence for, or against, another: it stays.
            retain |= ~((same_alignment & covered) | (finite & (overlap > SAME_FACE_IOU)))
        order = rest[retain]
    return np.array(keep, dtype=int)


def similarity(source, target):
    """The 2x3 similarity transform (rotation, one scale, shift) taking source points onto target points (Umeyama)."""
    source_mean, target_mean = source.mean(0), target.mean(0)
    s, t = source - source_mean, target - target_mean
    u, d, vt = np.linalg.svd(t.T @ s / len(source))
    sign = np.eye(2)
    if np.linalg.det(u) * np.linalg.det(vt) < 0:
        sign[1, 1] = -1
    rotation = u @ sign @ vt
    scale = np.trace(np.diag(d) @ sign) / s.var(0).sum()
    shift = target_mean - scale * rotation @ source_mean
    return np.column_stack([scale * rotation, shift])


def spans_of(times, step):
    """The times, each one step long, as [start, end] spans with the neighbours joined."""
    spans = []
    for at in times:
        if spans and abs(spans[-1][1] - at) < step / 2:
            spans[-1][1] = round(at + step, 3)
        else:
            spans.append([round(at, 3), round(at + step, 3)])
    return spans


def iou(a, b):
    x1, y1, x2, y2 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter + 1e-9)


def blur(frame, box):
    """Blurs a face past recognition: its area (a fifth larger each way) shrunk to a few pixels and smoothed back."""
    height, width = frame.shape[:2]
    pad_x, pad_y = (box[2] - box[0]) * 0.2, (box[3] - box[1]) * 0.2
    x1, y1 = max(0, int(box[0] - pad_x)), max(0, int(box[1] - pad_y))
    x2, y2 = min(width, int(box[2] + pad_x)), min(height, int(box[3] + pad_y))
    if x2 - x1 < 2 or y2 - y1 < 2:
        return
    area = Image.fromarray(frame[y1:y2, x1:x2])
    small = area.resize((max(1, (x2 - x1) // 16), max(1, (y2 - y1) // 16)), Image.BILINEAR)
    frame[y1:y2, x1:x2] = np.asarray(small.resize(area.size, Image.BILINEAR).filter(ImageFilter.GaussianBlur(max(2, (x2 - x1) // 10))))


def voices_module():
    here = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'find-recurring-voices.py')
    spec = importlib.util.spec_from_file_location('find_recurring_voices', here)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


VOICE_WINDOW, VOICE_HOP = 1.5, 0.5   # seconds: each half second of speech is judged by the windows that cover it


def speech_regions(voices, audio, longest=None):
    """Stretches of speech as (first, last) sample positions, cut at `longest` samples when given; none is dropped."""
    import webrtcvad
    vad = webrtcvad.Vad(2)
    frame = voices.FRAME
    flags = []
    for at in range(0, len(audio), frame):
        piece = audio[at:at + frame]
        # VAD accepts whole frames. Pad only its last analysis frame, then clip its decision to actual source samples.
        if len(piece) < frame:
            piece = np.pad(piece, (0, frame - len(piece)))
        flags.append(vad.is_speech(piece.tobytes(), voices.RATE))
    regions, first, last = [], None, None
    for index, active in enumerate(flags + [False] * 11):
        if active:
            first = index if first is None else first
            last = index
        elif first is not None and index - last > 10:
            start, end = first * frame, min((last + 1) * frame, len(audio))
            while start < end:
                stop = min(start + longest, end) if longest else end
                regions.append((start, stop))
                start = stop
            first = last = None
    return regions


def agreed_voice_score(voices, agreed_voices, model=None):
    """Reuse the existing consented-reference comparison without summing channels into a cancelling waveform.

    Each caller-supplied reference still represents one agreed speaker. Its channel windows contribute to that same
    reference prototype; this neither grants permission to another speaker nor separates overlapping people.
    """
    session = ort.InferenceSession(model or voices.MODEL, providers=['CPUExecutionProvider'])
    print_of = lambda piece: voices.embed(session, piece.astype(np.float32) / 32768.0)
    agreed = []
    for path in agreed_voices:
        stream = audio_stream(path)
        channels = sound_channels(stream)
        if not channels:
            raise ValueError('An agreed-voice recording has no audio stream to compare.')
        prints = []
        for channel in range(channels):
            recording = voices.audio_from(path, 600, stream_index=stream['index'], channel_index=channel)
            prints.extend(print_of(recording[a:b]) for a, b in speech_regions(voices, recording, voices.RATE * 8))
        prints = [vector for vector in prints if vector is not None]
        if prints:
            agreed.append(voices.unit(np.mean(prints, axis=0)))
    agreed = np.array([vector for vector in agreed if vector is not None])
    score = lambda piece: (lambda vector: -1.0 if vector is None or not len(agreed) else float((agreed @ vector).max()))(print_of(piece))
    return score, int(len(agreed))


def silenced_stretches(video, agreed_voices, voice_match, model=None, *, stream_index=None, channel_index=None, prepared_voice=None):
    """(from, to) seconds of speech in the video by no one who agreed, judged against their recordings. Speakers can
    follow each other with no pause, so each half second of speech is scored by the 1.5 s windows that cover it and
    takes the lowest of their scores: a boundary between someone who agreed and someone who did not is silenced."""
    voices = voices_module()
    rate = voices.RATE
    audio = voices.audio_from(video, 4 * 3600, stream_index=stream_index, channel_index=channel_index)
    if len(audio) >= rate * 4 * 3600:
        raise ValueError('The video reaches the four-hour speech analysis limit; the whole sound was not proved analyzed, so no copy was made.')
    if not agreed_voices:
        # Nobody agreed to be matched, so every stretch of speech is silenced and the speaker model is not needed.
        return [(first / rate, last / rate) for first, last in speech_regions(voices, audio)], 0
    score, voices_used = prepared_voice if prepared_voice is not None else agreed_voice_score(voices, agreed_voices, model)
    silenced = []
    for first, last in speech_regions(voices, audio):
        start, end = first / rate, last / rate
        if end - start < VOICE_WINDOW:
            if score(audio[first:last]) < voice_match:
                silenced.append((start, end))
            continue
        windows = [min(at, end - VOICE_WINDOW) for at in np.arange(start, end - VOICE_WINDOW + VOICE_HOP, VOICE_HOP)]
        scores = [(at, score(audio[int(at * rate):int((at + VOICE_WINDOW) * rate)])) for at in windows]
        for cell in np.arange(start, end, VOICE_HOP):
            stop = min(cell + VOICE_HOP, end)
            covering = [value for at, value in scores if at < stop and at + VOICE_WINDOW > cell]
            if min(covering) < voice_match:
                if silenced and abs(silenced[-1][1] - cell) < 1e-6:
                    silenced[-1] = (silenced[-1][0], stop)
                else:
                    silenced.append((cell, stop))
    return silenced, voices_used


def sound_channels(stream):
    if stream is None:
        return 0
    channels = stream.get('channels')
    layout = stream.get('channel_layout') or {1: 'mono', 2: 'stereo'}.get(channels)
    if channels not in (1, 2) or layout != {1: 'mono', 2: 'stereo'}.get(channels):
        raise ValueError('Voice decisions need a known mono/stereo channel layout; unsupported channels cannot be retained from a mono-only absence decision.')
    return channels


def joined_stretches(stretches):
    """The reported time coverage is a union; the writer still keeps each channel's decisions separate."""
    joined = []
    for first, last in sorted(stretches):
        if joined and first <= joined[-1][1]:
            joined[-1] = (joined[-1][0], max(last, joined[-1][1]))
        else:
            joined.append((first, last))
    return joined


def audio_stream(path):
    """One explicit analyzed audio stream; one track's speech decisions must never be applied to other tracks."""
    answer = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a', '-show_entries',
        'stream=index,codec_name,sample_fmt,sample_rate,channels,channel_layout,time_base,start_pts,duration_ts', '-of', 'json', path],
        capture_output=True, check=True, text=True, timeout=120)
    if answer.stderr.strip():
        raise ValueError('The source audio streams could not be read without errors.')
    streams = json.loads(answer.stdout).get('streams', [])
    if len(streams) > 1:
        raise ValueError('Multiple audio streams need separate voice decisions; one stream cannot authorize or silence the others. No copy was made.')
    return streams[0] if streams else None


def audio_clock(path, stream):
    """Bind concatenated decoded samples to one continuous presentation clock before changing sound.

    Container timestamps may round to their own tick (e.g. Matroska milliseconds). Larger gaps, missing timestamps,
    rate/format changes and unknown layouts are refused rather than flattened or guessed. No samples are resampled.
    """
    try:
        rate = int(stream['sample_rate'])
        tick = Fraction(stream['time_base'])
        channels = int(stream['channels'])
        layout = stream.get('channel_layout') or {1: 'mono', 2: 'stereo'}.get(channels)
        sample_format = stream['sample_fmt'].removesuffix('p')
        codec = {'u8': 'pcm_s16le', 's16': 'pcm_s16le', 's32': 'pcm_s32le',
                 'flt': 'pcm_f32le', 'dbl': 'pcm_f64le'}[sample_format]
        if rate <= 0 or tick <= 0 or layout not in ('mono', 'stereo') or channels != {'mono': 1, 'stereo': 2}[layout]:
            raise ValueError('unsupported clock or channel layout')
    except (KeyError, TypeError, ValueError, ZeroDivisionError) as error:
        raise ValueError('Silencing needs a known mono/stereo sample format and audio clock; this input cannot be preserved exactly.') from error
    answer = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', str(stream['index']), '-show_frames',
        '-show_entries', 'frame=stream_index,best_effort_timestamp,nb_samples,sample_fmt,channels,channel_layout',
        '-of', 'json', path], capture_output=True, check=True, text=True, timeout=120)
    if answer.stderr.strip():
        raise ValueError('The source audio could not be fully decoded without errors.')
    frames = json.loads(answer.stdout).get('frames', [])
    samples, first, previous = 0, None, None
    tolerance = tick if tick > Fraction(1, rate) else Fraction(0)
    try:
        for frame in frames:
            stamp = int(frame['best_effort_timestamp']) * tick
            count = int(frame['nb_samples'])
            if (frame['stream_index'] != stream['index'] or count <= 0
                    or frame['sample_fmt'] != stream['sample_fmt'] or frame['channels'] != channels
                    or (frame.get('channel_layout') or layout) != layout):
                raise ValueError('audio format changes')
            if first is None:
                first = stamp
            if ((previous is not None and stamp <= previous)
                    or abs(stamp - first - Fraction(samples, rate)) > tolerance):
                raise ValueError('audio timestamp gap or overlap')
            samples += count
            previous = stamp
            if samples > rate * 4 * 3600:
                raise ValueError('audio exceeds the existing four-hour speech analysis limit')
        if first is None or not samples:
            raise ValueError('no decoded audio samples')
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError('The audio sample clock is not continuous and fully supported; no silence copy was made: ' + str(error)) from error
    decoded_samples = samples
    if 'start_pts' in stream and 'duration_ts' in stream:
        presented = ((int(stream['start_pts']) + int(stream['duration_ts'])) * tick - first) * rate
        if presented.denominator != 1 or not 0 < presented <= decoded_samples:
            raise ValueError('The declared audio end cannot be bound to complete decoded samples; no copy was made.')
        samples = int(presented)
    elif not stream['codec_name'].startswith('pcm_') and stream['codec_name'] not in ('flac', 'alac'):
        raise ValueError('This compressed stream has no exact presented sample bound; codec padding cannot be guessed.')
    return {'rate': rate, 'samples': samples, 'decoded_samples': decoded_samples, 'first': first, 'tick': tick, 'channels': channels,
            'layout': layout, 'sample_format': sample_format, 'codec': codec}


def silence_audio_options(silenced, clock, analysis_rate, *, channel_spans=None):
    """Half-open decoded-sample masks, with at most one native sample of outward boundary rounding.

    aeval's n counts decoded samples, independent of stream/container PTS. PCM keeps zero samples zero and preserves
    the native precision outside each mask; a new lossy AAC encode can leak across a boundary or alter adjacent sound.
    """
    decisions = channel_spans if channel_spans is not None else [silenced] * clock['channels']
    if len(decisions) != clock['channels']:
        raise ValueError('Every source channel needs its own speech decisions.')
    expressions = []
    for channel, stretches in enumerate(decisions):
        spans = []
        for first, last in stretches:
            if not (math.isfinite(first) and math.isfinite(last) and 0 <= first < last):
                raise ValueError('A speech decision has an invalid sample interval.')
            begin, end = round(first * analysis_rate), round(last * analysis_rate)
            if abs(first - begin / analysis_rate) > 1e-6 or abs(last - end / analysis_rate) > 1e-6:
                raise ValueError('A speech decision is not bound to the analyzed sample grid.')
            start = begin * clock['rate'] // analysis_rate
            stop = (end * clock['rate'] + analysis_rate - 1) // analysis_rate
            if start >= clock['decoded_samples'] or stop > clock['decoded_samples'] + math.ceil(clock['rate'] / analysis_rate):
                raise ValueError('A speech decision extends beyond the decoded source sound.')
            if start < clock['samples']:
                spans.append((start, min(stop, clock['samples'])))
        selected = '+'.join(f'gte(n,{start})*lt(n,{stop})' for start, stop in joined_stretches(spans)) or '0'
        expressions.append(f'if({selected},0,val({channel}))')
    # A decoded AAC frame can include samples after the MP4 presentation end. They are padding, not adjacent speech.
    return ['-af', f"atrim=end_sample={clock['samples']},aeval='{'|'.join(expressions)}':c=same", '-c:a', clock['codec']]


def video_output_clock(grid, audio_rate=None):
    origin = grid['container_start_s']
    if origin is None or grid['first_timestamp_s'] < origin:
        raise ValueError('The source video/container timing origin cannot be preserved. Use an exact bounded camera window and keep its original audio in the existing timeline.')
    start = grid['first_timestamp_s'] - origin
    rate_numerator = grid['fps_numerator'] // math.gcd(grid['fps_numerator'], grid['fps_denominator'])
    clock_scale = math.lcm(rate_numerator, 1000000, audio_rate or 1)
    if clock_scale > 2147483647:
        raise ValueError('The source frame rate cannot share an exact supported packet clock with its timing origin.')
    options = ['-fps_mode', 'passthrough']
    if start:
        # Raw pictures begin at zero. Preserve their original offset from the second input's untouched audio clock.
        shift = f'{start:.9f}'
        options += ['-bsf:v', f'setts=pts=(PTS*TB+{shift})/TB_OUT:dts=(DTS*TB+{shift})/TB_OUT:duration=DURATION*TB/TB_OUT:time_base=1/{clock_scale}']
    # The default millisecond MP4 edit-list clock also rounds an untouched sound/picture offset.
    options += ['-movie_timescale', str(clock_scale)]
    return start, options


def check_silenced_output(path, source_clock, source_grid):
    stream = audio_stream(path)
    if not stream or stream['codec_name'] != source_clock['codec']:
        raise ValueError('The encoded silence copy did not preserve the selected lossless sample representation.')
    made = audio_clock(path, stream)
    if any(made[key] != source_clock[key] for key in ('rate', 'samples', 'channels', 'layout')):
        raise ValueError('The encoded silence copy changed the source audio sample count, rate or layout.')
    wanted = source_clock['first'] - Fraction(str(source_grid['container_start_s']))
    if abs(made['first'] - wanted) > Fraction(1, source_clock['rate']) + Fraction(1, 1000000):
        raise ValueError('The encoded silence copy changed the relative audio/video clock.')


def probe(path):
    answer = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate:format=duration', '-of', 'json', path], capture_output=True, check=True, text=True)
    info = json.loads(answer.stdout)
    stream = info['streams'][0]
    top, bottom = (stream.get('avg_frame_rate') or '30/1').split('/')
    fps = float(top) / float(bottom or 1) if float(bottom or 1) else 30.0
    return int(stream['width']), int(stream['height']), fps or 30.0, float(info.get('format', {}).get('duration') or 0)


def file_stamp(path):
    stat = Path(path).stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def checked_identity(path):
    before = file_stamp(path)
    identity = identity_of_file_bytes(path)
    if file_stamp(path) != before:
        raise ValueError('A person-track input changed while its identity was read.')
    return identity, before


def same_file(first, second):
    return (Path(first).resolve() == Path(second).resolve()
            or Path(first).exists() and Path(second).exists() and os.path.samefile(first, second))


def mask_reader(path):
    # One decoder thread per active track; masks are streamed, never collected as a whole video in memory.
    return subprocess.Popen([FFMPEG, '-v', 'error', '-xerror', '-threads', '1', '-i', str(path), '-map', '0:v:0',
                             '-vsync', '0', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def read_mask_frame(reader, width, height, pixels):
    raw = reader.stdout.read(width * height)
    if len(raw) != width * height:
        raise ValueError('A person mask is missing a decoded frame. Regenerate it with the existing tracker.')
    mask = np.frombuffer(raw, dtype=np.uint8).reshape(height, width)
    if np.any((mask != 0) & (mask != 255)) or int(np.count_nonzero(mask)) != pixels or pixels == 0:
        raise ValueError('A person mask is empty, nonbinary or differs from its tracker result. Regenerate it.')
    return mask


def finish_mask_reader(reader):
    extra = reader.stdout.read(1)
    if extra:
        stop_mask_reader(reader)
        raise ValueError('A person mask has extra decoded frames.')
    error = reader.stderr.read().decode('utf-8', errors='replace')
    code = reader.wait()
    reader.stdout.close()
    reader.stderr.close()
    if code or error.strip():
        raise ValueError('A person mask has extra frames or a decode error: ' + error.strip()[:200])


def stop_mask_reader(reader):
    if reader.poll() is None:
        reader.terminate()
    for pipe in (reader.stdout, reader.stderr):
        if pipe is not None and not pipe.closed:
            pipe.close()
    try:
        reader.wait(timeout=10)
    except subprocess.TimeoutExpired:
        reader.kill()
        reader.wait()


def blur_person_mask(frame, mask):
    """Blur the entire tracked silhouette, including raised arms and a turned head, preserving every outside pixel.

    No head position is guessed from a fraction of the body's height. The track still needs visual coverage review.
    """
    height, width = frame.shape[:2]
    selected = np.asarray(Image.fromarray(mask).resize((width, height), Image.Resampling.NEAREST)) > 0
    ys, xs = np.nonzero(selected)
    if not len(xs):
        raise ValueError('The person mask has no foreground after mapping to the source picture.')
    hidden = frame.copy()
    blur(hidden, [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1])
    frame[selected] = hidden[selected]


class PersonTracks:
    """A consumer of the existing SAM tracker result and mask video, with a checked source-frame binding.

    Frames stay on their original indices. A 12-fps track cannot cover a 24-fps source; regenerate with the source rate.
    Matroska masks have millisecond timestamps, so grid checks allow at most one millisecond, always below half a frame.
    Legacy unbound masks, gaps and empty foreground are refused rather than treated as permission to show a person.
    """
    def __init__(self, video, tracks, out):
        if not isinstance(tracks, list) or not tracks or len(tracks) > 50:
            raise ValueError('person_tracks must contain one to 50 existing tracker results and masks.')
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'read-a-videos-shape' / 'do-work'))
        from read_videos_shape import probe_frame_grid
        self.video, self.source_identity, self.source_stamp = video, *checked_identity(video)
        self.grid = probe_frame_grid(video, .001)
        self.output_video_start, self.output_clock = video_output_clock(self.grid)
        self.items = []
        self.applied = 0
        self.inputs = [{'path': video, 'identity': self.source_identity}]
        self.tolerance = min(.001, .1 / self.grid['fps'])
        if same_file(out, video):
            raise ValueError('The masked copy must not overwrite its source video.')
        for entry in tracks:
            if (not isinstance(entry, dict) or set(entry) != {'result', 'mask'}
                    or any(not isinstance(entry[key], str) or not entry[key] for key in entry)):
                raise ValueError('Each person track needs the existing tracker result.json and mask.mkv paths.')
            if any(same_file(out, path) for path in entry.values()):
                raise ValueError('The masked copy must not overwrite its tracking evidence.')
            result_identity, result_stamp = checked_identity(entry['result'])
            result = json.loads(Path(entry['result']).read_text(encoding='utf-8'))
            if file_stamp(entry['result']) != result_stamp:
                raise ValueError('A person-track result changed while it was read.')
            if (not isinstance(result, dict)
                    or not all(isinstance(result.get(key), str) and IDENTITY.fullmatch(result[key])
                               for key in ('source_identity', 'mask_identity'))):
                raise ValueError('This legacy mask is not bound to source bytes. Regenerate it with tool:track-a-selected-object-in-a-video.')
            mask_identity, stamp = checked_identity(entry['mask'])
            if result['source_identity'] != self.source_identity or result['mask_identity'] != mask_identity:
                raise ValueError('The person track is not bound to these exact source and mask bytes.')
            for key in ('start', 'end', 'fps'):
                value = result.get(key)
                if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                    raise ValueError('The tracker result needs finite start, end and fps values.')
            for key in ('width', 'height', 'frames'):
                value = result.get(key)
                if isinstance(value, bool) or not isinstance(value, int) or value < 1:
                    raise ValueError('The tracker result needs positive integer dimensions and frame count.')
            if max(result['width'], result['height']) > 720 or result['frames'] > 901 or not 1 <= result['fps'] <= 30:
                raise ValueError('The person mask is outside the existing tracker output limits.')
            pixels = result.get('pixels')
            if (not isinstance(pixels, list) or len(pixels) != result['frames']
                    or any(isinstance(n, bool) or not isinstance(n, int) or not 0 < n <= result['width'] * result['height'] for n in pixels)):
                raise ValueError('Every tracked person frame needs nonempty measured mask pixels; regenerate gaps.')
            fps = self.grid['fps']
            start, end = result['start'], result['end']
            first, stop = round(start * fps), round(end * fps)
            if (not 0 <= first < stop <= self.grid['frames'] or end - start > 30
                    or abs(start - first / fps) > self.tolerance or abs(end - stop / fps) > self.tolerance
                    or stop - first != result['frames'] or not math.isclose(result['fps'], fps, rel_tol=1e-6)):
                raise ValueError(f'The person track must cover exact source frame boundaries at the source rate; regenerate without resampling with tool:track-a-selected-object-in-a-video --fps {fps:.12g}.')
            source_frame_range = result.get('source_frame_range')
            if (not isinstance(source_frame_range, list) or len(source_frame_range) != 2
                    or any(type(index) is not int for index in source_frame_range)
                    or source_frame_range != [first, stop]):
                raise ValueError('The mask lacks exact decoded source-frame selection evidence. Regenerate it with tool:track-a-selected-object-in-a-video at the source rate.')
            grid = probe_frame_grid(entry['mask'], self.tolerance)
            if (grid['width'] != result['width'] or grid['height'] != result['height']
                    or grid['frames'] != result['frames'] or not math.isclose(grid['fps'], fps, rel_tol=1e-6)
                    or abs(grid['width'] * self.grid['height'] - grid['height'] * self.grid['width']) > max(self.grid['width'], self.grid['height'])):
                raise ValueError('The decoded person mask differs in dimensions, aspect ratio, frame count or rate.')
            reader = mask_reader(entry['mask'])
            try:
                for count in pixels:
                    read_mask_frame(reader, grid['width'], grid['height'], count)
                finish_mask_reader(reader)
            finally:
                if reader.poll() is None:
                    stop_mask_reader(reader)
            self.inputs.extend([{'path': entry['mask'], 'identity': mask_identity},
                                {'path': entry['result'], 'identity': result_identity}])
            self.items.append({'path': entry['mask'], 'stamp': stamp, 'result': result,
                               'result_path': entry['result'], 'result_stamp': result_stamp,
                               'first': first, 'stop': stop, 'next': first, 'reader': None})
        self.ensure_unchanged()

    def ensure_unchanged(self):
        if file_stamp(self.video) != self.source_stamp or any(
                file_stamp(item['path']) != item['stamp'] or file_stamp(item['result_path']) != item['result_stamp']
                for item in self.items):
            raise ValueError('A source, mask or result changed after its person-track evidence was checked.')

    def apply(self, frame, index):
        count = 0
        for item in self.items:
            if not item['first'] <= index < item['stop']:
                continue
            if index != item['next']:
                raise ValueError('Person masks must be consumed on the exact source frame grid.')
            if item['reader'] is None:
                self.ensure_unchanged()
                item['reader'] = mask_reader(item['path'])
            result = item['result']
            mask = read_mask_frame(item['reader'], result['width'], result['height'], result['pixels'][index - item['first']])
            blur_person_mask(frame, mask)
            item['next'] += 1
            if item['next'] == item['stop']:
                finish_mask_reader(item['reader'])
                item['reader'] = None
            count += 1
        self.applied += count
        return count

    def finish(self, frames):
        if frames != self.grid['frames'] or any(item['next'] != item['stop'] for item in self.items):
            raise ValueError('The video ended before every checked person mask was consumed.')
        self.ensure_unchanged()

    def close(self):
        for item in self.items:
            if item['reader'] is not None:
                stop_mask_reader(item['reader'])
                item['reader'] = None

    def record_output(self, path):
        # Raw frames enter ffmpeg through a pipe. The tool itself records the checked masks/results that made those frames.
        self.ensure_unchanged()
        return record_made_from(path, tool='tool:blur-faces-not-agreed', recipe='tool:blur-faces-not-agreed', inputs=self.inputs)


def main():
    asked = json.load(sys.stdin)
    models = {**MODELS, **(asked.get('models') or {})}
    out = asked.get('out') or OUT
    if same_file(out, asked['video']):
        raise ValueError('The masked copy must not overwrite its source video.')
    person_tracks = PersonTracks(asked['video'], asked['person_tracks'], out) if asked.get('person_tracks') else None
    selected_audio = audio_stream(asked['video'])
    audio_channels = sound_channels(selected_audio)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    faces = Faces(models['detector'], models['recognizer'])
    people = People(models['people'])
    match = float(asked.get('match') or 0.363)

    agreed, without = agreed_prints(faces, asked.get('agreed') or [])

    agreed_voices = asked.get('agreed_voices') or []
    voices_used, channel_spans = 0, []
    prepared_voice = agreed_voice_score(voices_module(), agreed_voices, models.get('voice')) if selected_audio and agreed_voices else None
    for channel in range(audio_channels):
        stretches, voices_used = silenced_stretches(asked['video'], agreed_voices, float(asked.get('voice_match') or 0.5),
            models.get('voice'), stream_index=selected_audio['index'], channel_index=channel, prepared_voice=prepared_voice)
        channel_spans.append(stretches)
    silenced = joined_stretches([stretch for channel in channel_spans for stretch in channel])
    sound = ['-c:a', 'copy']
    grid = person_tracks.grid if person_tracks else None
    if grid is None:
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'read-a-videos-shape' / 'do-work'))
        from read_videos_shape import probe_frame_grid
        grid = probe_frame_grid(asked['video'], .001)
    output_clock = person_tracks.output_clock if person_tracks else video_output_clock(grid)[1]
    clock = None
    if silenced:
        clock = audio_clock(asked['video'], selected_audio)
        sound = silence_audio_options(silenced, clock, voices_module().RATE, channel_spans=channel_spans)
        _, output_clock = video_output_clock(grid, clock['rate'])

    width, height, fps, seconds = probe(asked['video'])
    size = width * height * 3
    source_grid = ['-map', '0:v:0', '-vsync', '0'] if grid else []
    sound_map = ['-map', f"1:{selected_audio['index']}"] if silenced else ['-map', '1:a?']
    # The declared output only appears once the whole copy is made (and, with silenced sound, its encoded clock is verified).
    # A refusal at any frame leaves no truncated video at `out`, and an output kept earlier stays as it was.
    handle, written = tempfile.mkstemp(prefix='mask-copy-', suffix='.mp4', dir=os.path.dirname(os.path.abspath(out)))
    os.close(handle)
    reader = None
    try:
        reader = subprocess.Popen([FFMPEG, '-v', 'error', '-i', asked['video'], *source_grid, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], stdout=subprocess.PIPE)
        writer = subprocess.Popen([FFMPEG, '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{width}x{height}', '-r', f'{fps}', '-i', '-',
                                   '-i', asked['video'], '-map', '0:v', *sound_map, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
                                   '-pix_fmt', 'yuv420p', *sound, *output_clock, '-movflags', '+faststart', written], stdin=subprocess.PIPE)
    except OSError:
        if reader is not None:
            reader.stdout.close()
            reader.terminate()
            reader.wait()
        Path(written).unlink(missing_ok=True)
        made_from_of(written).unlink(missing_ok=True)
        raise

    tracks = []  # each: box, kept (fresh agreement), last frame seen, id
    seen_ids, blurred_ids, kept_ids = set(), set(), set()
    frames, next_id = 0, 0
    ghosts, people_blurred = [], 0  # person boxes blurred now or held after a missed frame; frames that had one
    # Spans find-who saw a person unknown in: the whole picture is blurred through them, faces found or not, so a person the
    # detector misses is never shown. A frame counts as blurred when it has a blurred face or sits in one of these spans.
    unknown = [(float(first), float(last)) for first, last in asked.get('unknown_spans') or []]
    blurred_at = []
    complete = False
    try:
        while True:
            raw = reader.stdout.read(size)
            if len(raw) < size:
                if raw:
                    raise ValueError('The source ended with an incomplete picture.')
                break
            frame = np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3).copy()
            for face in faces.find(frame):
                box = face[:4]
                # A detection owns its track for this frame; another face must not overwrite its box or agreement.
                track = max((t for t in tracks if t['seen'] != frames), key=lambda t: iou(t['box'], box), default=None)
                if track is None or iou(track['box'], box) < 0.3:
                    track = {'id': next_id, 'kept': False}
                    next_id += 1
                    tracks.append(track)
                track['box'], track['seen'] = box, frames
                # Overlapping positions keep tracking continuity, never somebody else's agreement.
                track['kept'] = bool(len(agreed)) and float((agreed @ faces.print_of(frame, face)).max()) >= match
            seen_people, original = people.find(frame), frame.copy()
            tracks = [track for track in tracks if frames - track['seen'] <= KEEP_BLURRED_FRAMES]
            for track in tracks:
                # Missing current evidence cannot retain a previous frame's permission to show a face.
                if track['seen'] != frames:
                    track['kept'] = False
            # Every person without an agreed face is blurred whole, and one missed for a frame stays blurred where last seen, as a face does.
            # An agreed face is put back before the faces not agreed are blurred, so a person's box never hides it and it never shows another face.
            kept_boxes = [track['box'] for track in tracks if track['kept']]
            hidden = people_to_blur(seen_people, kept_boxes)
            for box in hidden:
                held = max((g for g in ghosts if g['seen'] != frames), key=lambda g: iou(g['box'], box), default=None)
                if held is None or iou(held['box'], box) < 0.3:
                    held = {}
                    ghosts.append(held)
                held['box'], held['seen'] = box, frames
            ghosts = [g for g in ghosts if g['seen'] == frames or (frames - g['seen'] <= KEEP_BLURRED_FRAMES
                      and not any(iou(g['box'], p[:4]) >= 0.3 for p in seen_people))]
            for ghost in ghosts:
                blur(frame, ghost['box'])
            for x1, y1, x2, y2 in kept_boxes:
                frame[int(y1):int(y2), int(x1):int(x2)] = original[int(y1):int(y2), int(x1):int(x2)]
            people_blurred += bool(ghosts)
            for track in tracks:
                seen_ids.add(track['id'])
                if track['kept']:
                    kept_ids.add(track['id'])
                else:
                    blurred_ids.add(track['id'])
                    blur(frame, track['box'])
            masked_people = person_tracks.apply(frame, frames) if person_tracks else 0
            at = frames / fps
            whole = any(first <= at <= last for first, last in unknown)
            if whole:
                blur(frame, [0, 0, width, height])
            if whole or masked_people or ghosts or any(not track['kept'] for track in tracks):
                blurred_at.append(at)
            writer.stdin.write(frame.tobytes())
            frames += 1
        if reader.wait() != 0:
            raise ValueError('The source video could not be fully decoded.')
        if person_tracks:
            person_tracks.finish(frames)
        if grid and frames != grid['frames']:
            raise ValueError('The decoded video frame count changed while preserving the source audio clock.')
        complete = True
    finally:
        reader.stdout.close()
        if reader.poll() is None:
            reader.terminate()
            reader.wait()
        try:
            writer.stdin.close()
        except BrokenPipeError:
            pass  # The actual nonzero writer result below owns this failure and prevents publication.
        writer_code = writer.wait()
        if person_tracks:
            person_tracks.close()
        if not complete or writer_code != 0:
            Path(written).unlink(missing_ok=True)
            made_from_of(written).unlink(missing_ok=True)
    if writer_code != 0:
        raise SystemExit('The blurred copy could not be written.')
    try:
        if silenced:
            check_silenced_output(written, clock, grid)
            if not made_from_of(written).is_file():
                raise ValueError('The verified silence copy has no writer provenance.')
        os.replace(written, out)
        if made_from_of(written).is_file():
            os.replace(made_from_of(written), made_from_of(out))
    finally:
        Path(written).unlink(missing_ok=True)
        made_from_of(written).unlink(missing_ok=True)
    if person_tracks:
        person_tracks.record_output(out)
    print(json.dumps({'result': {
        'frames': frames, 'seconds': seconds or frames / fps, 'width': width, 'height': height,
        'faces': len(seen_ids), 'blurred': len(blurred_ids), 'kept': len(kept_ids - blurred_ids),
        'agreed_faces': int(len(agreed)), 'pictures_without_a_face': without, 'agreed_voices': voices_used,
        'silenced': len(silenced), 'silenced_seconds': round(sum(last - first for first, last in silenced), 2), 'video_bytes': os.path.getsize(out),
        'blurred_spans': spans_of(blurred_at, 1 / fps), 'unknown_spans': [[first, last] for first, last in unknown],
        'person_tracks': len(person_tracks.items) if person_tracks else 0,
        'masked_person_frames': person_tracks.applied if person_tracks else 0,
        'people_blurred_frames': people_blurred,
    }}))


def agreed_prints(faces, paths):
    """The face print of each agreed picture (its largest face), and the names of the pictures with no face in them."""
    agreed, without = [], []
    for path in paths:
        picture = np.asarray(Image.open(path).convert('RGB'))
        found = faces.find(picture)
        if not len(found):
            without.append(path.rsplit('/', 1)[-1])
            continue
        largest = found[np.argmax((found[:, 2] - found[:, 0]) * (found[:, 3] - found[:, 1]))]
        agreed.append(faces.print_of(picture, largest))
    return (np.array(agreed) if agreed else np.zeros((0, 128))), without


def blur_one_picture(faces, people, agreed, without, match, asked, out):
    """One picture in, one picture out: every face not agreed is blurred, every person without an agreed face is blurred whole, and the
    whole picture is blurred when find-who saw an unknown person in it (a still's one span covers 0 to 0). Answers the result the
    picture row declares."""
    original = np.asarray(Image.open(asked['picture']).convert('RGB'))
    picture = original.copy()  # Earlier masks must never change another face's recognition input.
    height, width = picture.shape[:2]
    found = faces.find(original)
    kept = blurred = 0
    kept_faces, unknown_faces = [], []
    for face in found:
        if len(agreed) and float((agreed @ faces.print_of(original, face)).max()) >= match:
            kept += 1
            kept_faces.append(face[:4])
        else:
            unknown_faces.append(face[:4])
    seen = people.find(original)
    hidden = people_to_blur(seen, kept_faces)
    for box in hidden:
        blur(picture, box)
    for x1, y1, x2, y2 in kept_faces:  # an agreed face is put back before the faces not agreed are blurred
        picture[int(y1):int(y2), int(x1):int(x2)] = original[int(y1):int(y2), int(x1):int(x2)]
    for box in unknown_faces:
        blur(picture, box)
        blurred += 1
    unknown = bool(asked.get('unknown_spans'))
    if unknown:
        blur(picture, [0, 0, width, height])
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    Image.fromarray(picture).save(out, quality=95)
    return {
        'width': width, 'height': height, 'faces': len(found), 'blurred': blurred, 'kept': kept,
        'people': len(seen), 'people_blurred': len(hidden),
        'agreed_faces': int(len(agreed)), 'pictures_without_a_face': without,
        'blurred_spans': [[0, 0]] if (blurred or hidden or unknown) else [], 'unknown_spans': [[0, 0]] if unknown else [],
        'picture_bytes': os.path.getsize(out),
    }


def main_picture():
    """A still picture in, the same picture out. Reads the same input as the video run, with picture in place of video, and
    prints the result the picture row declares."""
    asked = json.load(sys.stdin)
    models = {**MODELS, **(asked.get('models') or {})}
    faces = Faces(models['detector'], models['recognizer'])
    people = People(models['people'])
    agreed, without = agreed_prints(faces, asked.get('agreed') or [])
    print(json.dumps({'result': blur_one_picture(faces, people, agreed, without, float(asked.get('match') or 0.363), asked, asked.get('out') or PICTURE_OUT)}))


def main_frames():
    """Live frames, one at a time, with YuNet and SFace loaded once: each line of standard input is one picture's input (the
    picture row's input: picture, out, agreed, match, unknown_spans, and models on the first line only), and each answer is
    one line, { result } as the picture row declares plus ms, or { error } for that frame alone, which the caller turns
    into no frame. The agreed pictures' prints are made once for each set of agreed pictures, not once per frame."""
    faces = people = prints = None
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            asked = json.loads(line)
            started = time.perf_counter()
            if faces is None:
                models = {**MODELS, **(asked.get('models') or {})}
                faces = Faces(models['detector'], models['recognizer'])
                people = People(models['people'])
            agreed_paths = tuple(asked.get('agreed') or [])
            if prints is None or prints[0] != agreed_paths:
                prints = (agreed_paths, *agreed_prints(faces, list(agreed_paths)))
            result = blur_one_picture(faces, people, prints[1], prints[2], float(asked.get('match') or 0.363), asked, asked['out'])
            answer = {'result': {**result, 'ms': round((time.perf_counter() - started) * 1000, 1)}}
        except Exception as error:  # one frame's failure is that frame's answer; the frame is never passed on unblurred
            answer = {'error': f'{type(error).__name__}: {error}'}
        print(json.dumps(answer), flush=True)


if __name__ == '__main__':
    main_frames() if '--frames' in sys.argv else main_picture() if '--picture' in sys.argv else main()
