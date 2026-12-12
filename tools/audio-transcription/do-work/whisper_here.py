"""Speech to text with word times: the tool's one hearing road, hearing/lib/hearing, first; the Whisper engines only where it is
not installed.

Drop-in for `mlx_whisper.transcribe(path, path_or_hf_repo=..., **options)`; returns the same shape
({"text", "language", "segments": [{"id", "start", "end", "text", "words": [{"word", "start", "end", "probability"}]}]}).

Which engine runs is what the computer has (this folder's README.md, "Whisper on whatever engine the computer has"):
  WHISPER_BACKEND=hearing|mlx|faster|openai picks one; otherwise the first that imports, in that order:
  - hearing   the hearing road (hearing/lib/hearing/footage/transcribe.py: vocal separation under music, Silero VAD, Parakeet-TDT
              through sherpa-onnx or faster-whisper, hallucination guards, filler scan, each word's edges snapped to its sound),
              in the tool's own environment (hearing/requirements.txt); its words also carry "type" (word or filler) and
              "bounded". Who speaks is never named here: speaker identification is tools/know-who-is-in-this (voice and face);
  - mlx       mlx_whisper (Apple silicon only), the engine the films' numbers were measured with;
  - faster    faster-whisper (CTranslate2: cuda or cpu), same Whisper weights converted;
  - openai    openai-whisper (torch: cuda, mps or cpu).
The model name is mapped: mlx-community/whisper-large-v3-turbo -> large-v3-turbo, and so on ("auto" lets the hearing road choose:
Parakeet for its 25 languages). Word times from another engine are close but not byte-identical to mlx_whisper's; a result says
which engine made it in result["engine"].
"""
import importlib.util
import os
import re

ENGINES = ("hearing", "mlx", "faster", "openai")
MODULE = {"hearing": "sherpa_onnx", "mlx": "mlx_whisper", "faster": "faster_whisper", "openai": "whisper"}
HEARING = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hearing", "lib")
PAUSE_S = 1.0
PASSED = ("language", "word_timestamps", "condition_on_previous_text", "initial_prompt", "temperature",
          "no_speech_threshold", "compression_ratio_threshold")


def engine():
    asked = os.environ.get("WHISPER_BACKEND")
    if asked:
        if asked not in ENGINES:
            raise SystemExit(f"WHISPER_BACKEND={asked}: use one of {', '.join(ENGINES)}")
        return asked
    for name in ENGINES:
        if importlib.util.find_spec(MODULE[name]) is not None:
            return name
    raise SystemExit("This computer has no speech-to-text engine: make the tool's environment from hearing/requirements.txt, or install mlx-whisper (Apple), faster-whisper or openai-whisper")


def model_name(repo):
    """'mlx-community/whisper-large-v3-turbo' -> 'large-v3-turbo' (the name faster-whisper and openai-whisper use)."""
    base = repo.rsplit("/", 1)[-1]
    base = re.sub(r"^whisper-", "", base)
    return re.sub(r"-(mlx|4bit|8bit|q4|fp16)$", "", base)


_LOADED = {}


def _faster_model(name):
    """one faster-whisper model per name per process, so a warm queue loads it once (mlx_whisper keeps its own)"""
    from faster_whisper import WhisperModel
    key = (WhisperModel, name, os.environ.get("WHISPER_DEVICE", "auto"))
    if key not in _LOADED:
        _LOADED[key] = WhisperModel(name, device=key[2], compute_type="default")
    return _LOADED[key]


def segments_of(words):
    """the hearing road's words (word and filler tokens; spacing dropped) as mlx_whisper-shaped segments, a new one after a pause
    of PAUSE_S or more; each word keeps its type and is marked bounded (its edges were snapped to its sound)"""
    out = []
    for w in words:
        if w.get("type", "word") not in ("word", "filler"):
            continue
        tok = {"word": w["text"], "start": w["start"], "end": w["end"], "probability": w.get("conf", w.get("confidence")), "type": w.get("type", "word"),
               "bounded": True}
        if not out or w["start"] - out[-1]["end"] >= PAUSE_S:
            out.append({"id": len(out), "start": w["start"], "end": w["end"], "text": "", "words": []})
        seg = out[-1]
        seg["words"].append(tok)
        seg["start"] = min(seg["start"], w["start"])
        seg["end"] = max(seg["end"], w["end"])
        seg["text"] = (seg["text"] + " " + w["text"]).strip()
    return out


def hear(audio, model="auto", language=None, work_dir=None, *, allow_silence=False):
    """Hear one recording. A checker may treat a silent track as an empty read so it can report missing words."""
    import sys
    import tempfile
    if HEARING not in sys.path:
        sys.path.insert(0, HEARING)
    from hearing.footage import transcribe as T
    with tempfile.TemporaryDirectory(dir=work_dir) as tmp:
        out = os.path.join(tmp, "heard.json")
        try:
            heard, _ = T.transcribe(str(audio), model=model, language=language, edit_dir=tmp, out_path=out)
        except T.SilentTrackError:
            if not allow_silence:
                raise
            return {"text": "", "language": language, "model": model, "engine": "hearing:silence", "segments": []}
    return {"text": heard.get("text", ""), "language": heard.get("language"), "model": heard.get("model"),
            "engine": "hearing:" + str(heard.get("engine") or heard.get("model")), "segments": segments_of(heard.get("words") or []),
            **{k: heard[k] for k in ("duration", "range", "heard_whole") if k in heard}}


def hearing_model(repo):
    """the hearing road's name for a caller's model: auto and its own names as they are, a Whisper repo by its plain name"""
    name = model_name(repo)
    return name if name in ("auto", "turbo", "large-v3-turbo", "large-v3", "medium", "medium.en", "small", "small.en", "base", "base.en",
                            "tiny.en", "parakeet", "parakeet-v2", "parakeet-v3") else "auto"


def transcribe(audio, path_or_hf_repo="mlx-community/whisper-large-v3-turbo", **options):
    options.pop("verbose", None)
    kind = engine()
    if kind == "hearing":
        return hear(audio, hearing_model(path_or_hf_repo), options.get("language"))
    if path_or_hf_repo in ("auto", "parakeet", "parakeet-v2", "parakeet-v3"):   # the road's own names mean the Whisper turbo model on a Whisper engine
        path_or_hf_repo = "mlx-community/whisper-large-v3-turbo" if kind == "mlx" else "large-v3-turbo"
    if kind == "mlx":
        import mlx_whisper
        result = mlx_whisper.transcribe(audio, path_or_hf_repo=path_or_hf_repo, **options)
        result["engine"] = "mlx_whisper"
        return result
    opts = {k: v for k, v in options.items() if k in PASSED}
    if kind == "openai":
        import whisper
        result = whisper.load_model(model_name(path_or_hf_repo)).transcribe(str(audio), **opts)
        result["engine"] = "openai-whisper"
        return result
    model = _faster_model(model_name(path_or_hf_repo))
    if isinstance(opts.get("temperature"), tuple):
        opts["temperature"] = list(opts["temperature"])
    segs, info = model.transcribe(str(audio), **opts)
    segments = []
    for i, s in enumerate(segs):
        words = [{"word": w.word, "start": w.start, "end": w.end, "probability": w.probability} for w in (s.words or [])]
        segments.append({"id": i, "seek": s.seek, "start": s.start, "end": s.end, "text": s.text, "tokens": list(s.tokens),
                         "temperature": s.temperature, "avg_logprob": s.avg_logprob, "compression_ratio": s.compression_ratio,
                         "no_speech_prob": s.no_speech_prob, **({"words": words} if opts.get("word_timestamps") else {})})
    return {"text": "".join(s["text"] for s in segments), "segments": segments, "language": info.language, "engine": "faster-whisper"}
