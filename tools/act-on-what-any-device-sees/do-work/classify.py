"""Name what each device sees, live: every masked frame from every device row gets one of the person's own labels.

A small local image-and-words model (the `classify.model` row of read-data/settings.json, run on this computer) scores
each frame against the request's labels; the labels are the person's words, never a list kept here. Runs in the
background (no window), and prints one JSON line per labelled frame, then one answer line with the timings.

    python3 -I classify.py REQUEST.json
REQUEST: { devices: [device rows], labels: ["a person swinging a racket", ...], seconds: 20, every_seconds: 0.2 }
Each line: { device, label, score, scores, taken_ms, labelled_ms, mask_ms, model_ms }
Answer:    { answer: { frames, per_frame_ms: {p50, p95}, model_ms: {p50, p95}, mask_ms: {p50, p95}, fps, rss_mb, load_s } }
"""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import Devices, answer, peak_rss_mb, percentiles, request_and_settings


def main():
    request, settings = request_and_settings(sys.argv[1], "classify")
    labels = request["labels"]
    if not isinstance(labels, list) or len(labels) < 2:
        raise SystemExit("give at least two labels, in the person's own words")
    t0 = time.perf_counter()
    import open_clip
    import torch
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model, _, preprocess = open_clip.create_model_and_transforms(settings["model"], pretrained=settings["pretrained"], device=device)
    model.eval()
    tokenizer = open_clip.get_tokenizer(settings["model"])
    with torch.no_grad():
        words = model.encode_text(tokenizer([settings["prompt"].format(label=label) for label in labels]).to(device))
        words = words / words.norm(dim=-1, keepdim=True)
    load_s = round(time.perf_counter() - t0, 2)
    from PIL import Image
    rows, per_frame, model_ms, mask_ms, peak = [], [], [], [], 0.0
    with Devices(request["devices"]) as devices:
        devices.wait_for_first()
        end = time.monotonic() + request.get("seconds", 20)
        for frames in devices.every(request.get("every_seconds", 0.2)):
            for f in frames:
                m0 = time.perf_counter()
                picture = preprocess(Image.fromarray(f["frame"][:, :, ::-1])).unsqueeze(0).to(device)
                with torch.no_grad():
                    seen = model.encode_image(picture)
                    seen = seen / seen.norm(dim=-1, keepdim=True)
                    scores = (100.0 * seen @ words.T).softmax(dim=-1)[0].tolist()
                spent = (time.perf_counter() - m0) * 1000
                best = max(range(len(labels)), key=scores.__getitem__)
                now = round(time.time() * 1000)
                row = {"device": f["device"], "label": labels[best], "score": round(scores[best], 3),
                       "scores": {l: round(s, 3) for l, s in zip(labels, scores)}, "taken_ms": f["taken_ms"],
                       "labelled_ms": now, "mask_ms": f["mask_ms"], "model_ms": round(spent, 1)}
                print(json.dumps(row), flush=True)
                rows.append(row)
                per_frame.append(now - f["taken_ms"])
                model_ms.append(spent)
                mask_ms.append(f["mask_ms"])
            peak = max(peak, peak_rss_mb())
            if time.monotonic() > end:
                break
    seconds = (rows[-1]["labelled_ms"] - rows[0]["labelled_ms"]) / 1000 if len(rows) > 1 else 0
    answer({"frames": len(rows), "per_frame_ms": percentiles(per_frame), "model_ms": percentiles(model_ms),
            "mask_ms": percentiles(mask_ms), "fps": round((len(rows) - 1) / seconds, 2) if seconds else None,
            "rss_mb": peak, "load_s": load_s, "model": f"{settings['model']} {settings['pretrained']} on {device}",
            "labels_seen": {l: sum(r["label"] == l for r in rows) for l in labels}})


if __name__ == "__main__":
    main()
