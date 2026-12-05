#!/usr/bin/env python3
# tools/audio-transcription/do-work/transcribe_mlx.py
#
# The MLX Whisper seam for tool:transcribe-file: one recording in, one JSON file out with every word's own seconds.
#
#   transcribe_mlx.py transcribe --audio FILE --out FILE.json --model-path REPO
#
# REPO is a Hugging Face model repo (for example mlx-community/whisper-small-mlx), read from the local cache. The
# engine is whisper_here.py's (mlx_whisper on Apple silicon); this file only shapes its answer for read-data/transcribe-a-file.mjs.
# Writes { full_text, language, engine, segments: [{ start, end, text, words: [{ word, start, end }] }] } and prints
# { "result": {...} } as its last line. A recording it cannot hear stops with the engine's own message on stderr.
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import whisper_here  # noqa: E402


@contextmanager
def scoped_models(models_dir, work_dir):
    """Read the granted models; write hearing caches only beneath this run's own working folder.

    The hearing library already resolves models below SHOWTIME_HOME/models. A link in a fresh run home preserves that
    layout without making the granted folder writable. These settings affect only this Python invocation, and are restored
    for in-process callers. Read-only mode also refuses first-use installs from local seeds, not just network downloads.
    """
    if not models_dir and not work_dir:
        yield None
        return
    if not models_dir or not work_dir:
        raise ValueError('Give --models-dir and --work-dir together.')
    models = Path(models_dir).resolve(strict=True)
    work = Path(work_dir).resolve(strict=True)
    if not models.is_dir() or not work.is_dir():
        raise ValueError('The granted models and run working folder must be existing directories.')
    with tempfile.TemporaryDirectory(prefix='hearing-', dir=work) as tmp:
        home = Path(tmp)
        (home / 'models').symlink_to(models, target_is_directory=True)
        values = {
            'SHOWTIME_HOME': str(home),
            'SHOWTIME_OFFLINE': '1',
            'SHOWTIME_READONLY_MODELS': '1',
            'SHOWTIME_AUTO_INSTALL': '0',
            'HF_HUB_OFFLINE': '1',
            'HF_HOME': str(home / 'hf'),
            'HF_HUB_CACHE': str(models / 'hub'),
            'XDG_CACHE_HOME': str(home / 'cache'),
        }
        previous = {key: os.environ.get(key) for key in values}
        previous_tmp = tempfile.tempdir
        try:
            os.environ.update(values)
            tempfile.tempdir = str(home)
            yield models
        finally:
            tempfile.tempdir = previous_tmp
            for key, value in previous.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value


def scoped_model_path(model, models):
    """Resolve an MLX snapshot without download; hearing uses its granted model tree directly."""
    if models is None:
        return model
    kind = whisper_here.engine()
    if kind == 'hearing':
        return model
    if kind == 'mlx':
        from huggingface_hub import snapshot_download
        if model in ('auto', 'parakeet', 'parakeet-v2', 'parakeet-v3'):
            model = 'mlx-community/whisper-large-v3-turbo'
        elif '/' not in model:
            raise ValueError('For the MLX environment give its supported Hugging Face model repo, or auto.')
        return snapshot_download(repo_id=model, cache_dir=str(models / 'hub'), local_files_only=True)
    raise ValueError('A scoped model folder needs the hearing or MLX environment; no other model cache is read.')


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value == value and abs(value) != float("inf")


def shape(heard):
    segments = []
    for segment in heard.get("segments", []):
        if not (finite(segment.get("start")) and finite(segment.get("end"))):
            continue
        words = [{"word": str(w.get("word", "")).strip(), "start": w["start"], "end": w["end"]}
                 for w in segment.get("words", []) if finite(w.get("start")) and finite(w.get("end"))]
        segments.append({"start": segment["start"], "end": segment["end"], "text": str(segment.get("text", "")).strip(), "words": words})
    return {"full_text": str(heard.get("text", "")).strip(), "language": heard.get("language"), "engine": heard.get("engine"), "segments": segments}


def main(argv=None):
    parser = argparse.ArgumentParser(prog="transcribe_mlx.py")
    commands = parser.add_subparsers(dest="command", required=True)
    t = commands.add_parser("transcribe")
    t.add_argument("--audio", required=True)
    t.add_argument("--out", required=True)
    t.add_argument("--model-path", required=True)
    t.add_argument("--models-dir")
    t.add_argument("--work-dir")
    t.add_argument("--language")
    args = parser.parse_args(argv)
    with scoped_models(args.models_dir, args.work_dir) as models:
        model = scoped_model_path(args.model_path, models)
        options = {"word_timestamps": True}
        if args.language:
            options["language"] = args.language
        answer = shape(whisper_here.transcribe(args.audio, path_or_hf_repo=model, **options))
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(answer, handle, ensure_ascii=False)
    print(json.dumps({"result": {"engine": answer["engine"], "segments": len(answer["segments"])}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
