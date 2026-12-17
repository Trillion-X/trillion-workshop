"""Time each way of finding a named control on a screen, cheapest first, on the device the request names.

Tier 1 needs no model: read the accessibility tree and match the label. Tier 2 asks a small GUI-grounding vision model
for a point, on the whole frame and on a foveated crop (only `fovea_px` square around where the caller looks: the
pointer or the changed region). The truth is the tree itself: each labelled control's frame; a point inside it is a hit.

Request (one JSON object, from the file named first or standard input):
  device       { id, tree: argv, capture: argv }  the commands that read this device. `tree` prints the
               accessibility tree as JSON with `elements` [{ role, title|description|value, frame: {x,y,width,height} }]
               and `displays`; `capture` writes a PNG of the main display to {path}. Any device that can give these
               (this Mac, a phone, another computer through the engine) is measured the same way.
  app          the app whose tree is read (its name or bundle id, passed to `tree` as {app})
  roles        the roles that count as controls (default AXButton, AXTextField, AXCheckBox, AXPopUpButton, AXLink,
               AXMenuButton, AXRadioButton, AXTab)
  targets      how many labelled controls to ask for (default 12, spread over the list)
  candidates   [{ id, runner: transformers-vl, model, prompt, coordinates: pixels | thousandths, max_pixels }]
  fovea_px     the side of the foveated crop in screen pixels (default 448)
  scratch      the folder this computer keeps scratch work in (or SCRATCH); the picture is kept there for the run
               and removed at the end.

Answer: { result: { device, tiers: { accessibility-tree: {...}, <candidate>: { full: {...}, fovea: {...} } } } } with
ms_per_step p50/p95, steps_per_second, hit_rate, peak_rss_mb, load_ms. Each candidate runs in a process of its own.
"""
import json
import os
import resource
import statistics
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "read-data"))
import computer  # noqa: E402

ROLES = ["AXButton", "AXTextField", "AXCheckBox", "AXPopUpButton", "AXLink", "AXMenuButton", "AXRadioButton", "AXTab"]


def ms(t0):
    return round((time.perf_counter() - t0) * 1000, 3)


def peak_rss_mb():
    r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(r / (1024 * 1024 if sys.platform == "darwin" else 1024), 1)


def stats(times, hits):
    p50 = statistics.median(times)
    return {"ms_per_step_p50": round(p50, 3), "ms_per_step_p95": round(sorted(times)[max(0, int(len(times) * 0.95) - 1)], 3),
            "steps_per_second": round(1000 / p50, 2) if p50 else None, "hit_rate": round(sum(hits) / len(hits), 3), "n": len(hits)}


def fill(argv, **values):
    return [a.format(**values) for a in argv]


def read_tree(device, app):
    t0 = time.perf_counter()
    out = subprocess.run(fill(device["tree"], app=app), capture_output=True, text=True, timeout=60)
    took = ms(t0)
    try:
        return json.loads(out.stdout), took
    except ValueError:
        computer.refuse(f"the device's tree command gave no JSON: {out.stdout[-300:]} {out.stderr[-300:]}")


def label(e):
    return next((e[k].strip() for k in ("title", "description", "value") if isinstance(e.get(k), str) and e[k].strip()), None)


def controls(tree, roles):
    seen, out = set(), []
    for e in tree.get("elements", []):
        name, f = label(e), e.get("frame")
        if e.get("role") in roles and name and f and f.get("width", 0) > 4 and f.get("height", 0) > 4 and name not in seen:
            seen.add(name)
            out.append({"label": name, "role": e["role"], "frame": f})
    return out


def inside(point, f, pad=0):
    x, y = point
    return f["x"] - pad <= x <= f["x"] + f["width"] + pad and f["y"] - pad <= y <= f["y"] + f["height"] + pad


def one(row, picture, display, targets, fovea_px):
    """In a child process: one vision candidate over every target, whole frame then fovea."""
    import re
    import torch
    from PIL import Image
    from transformers import AutoModelForImageTextToText, AutoProcessor
    t0 = time.perf_counter()
    folder = str(computer.snapshot(row["model"]))
    device = computer.device()
    model = AutoModelForImageTextToText.from_pretrained(folder, dtype=torch.bfloat16).to(device).eval()
    processor = AutoProcessor.from_pretrained(folder)
    if row.get("max_pixels"):
        processor.image_processor.max_pixels = row["max_pixels"]
        processor.image_processor.size = {"longest_edge": row["max_pixels"], "shortest_edge": 3136}
    load = ms(t0)
    shot = Image.open(picture).convert("RGB")
    scale = shot.width / display["width"]  # picture pixels per screen point

    def ask(image, target):
        messages = [{"role": "user", "content": [{"type": "image", "image": image},
                                                 {"type": "text", "text": row["prompt"].format(target=target)}]}]
        inputs = processor.apply_chat_template(messages, add_generation_prompt=True, tokenize=True, return_dict=True,
                                               return_tensors="pt").to(device)
        with torch.no_grad():
            out = model.generate(**inputs, max_new_tokens=row.get("max_new_tokens", 24), do_sample=False,
                                 stop_strings=row.get("stop", ["}"]), tokenizer=processor.tokenizer)
        text = processor.batch_decode(out[:, inputs["input_ids"].shape[1]:], skip_special_tokens=True)[0]
        nums = [float(n) for n in re.findall(r"-?\d+(?:\.\d+)?", text)[:2]]
        grid = inputs["image_grid_thw"][0].tolist()  # t, h, w in 14/16 px patches before merging
        return text, nums, grid

    def to_image_xy(nums, image, grid):
        if len(nums) < 2:
            return None
        if row.get("coordinates") == "thousandths":
            return nums[0] / 1000 * image.width, nums[1] / 1000 * image.height
        patch = processor.image_processor.patch_size
        rw, rh = grid[2] * patch, grid[1] * patch  # the resized picture the model saw
        return nums[0] / rw * image.width, nums[1] / rh * image.height

    result = {"load_ms": load}
    for mode in ("full", "fovea"):
        times, hits, said = [], [], []
        for i, t in enumerate(targets):
            f = t["frame"]
            if mode == "full":
                image, ox, oy = shot, 0, 0
            else:  # the fovea: a square around where the caller looks, the target off-centre by a fixed step
                cx = (f["x"] + f["width"] / 2 - display["x"]) * scale + ((i % 3) - 1) * fovea_px * 0.2
                cy = (f["y"] + f["height"] / 2 - display["y"]) * scale + ((i % 2) * 2 - 1) * fovea_px * 0.15
                ox = int(min(max(0, cx - fovea_px / 2), shot.width - fovea_px))
                oy = int(min(max(0, cy - fovea_px / 2), shot.height - fovea_px))
                image = shot.crop((ox, oy, ox + fovea_px, oy + fovea_px))
            t0 = time.perf_counter()
            text, nums, grid = ask(image, t["label"])
            times.append(ms(t0))
            xy = to_image_xy(nums, image, grid)
            point = None if xy is None else ((xy[0] + ox) / scale + display["x"], (xy[1] + oy) / scale + display["y"])
            hits.append(bool(point and inside(point, f, pad=4)))
            said.append({"target": t["label"], "said": text, "point": point})
        result[mode] = {**stats(times[1:] or times, hits), "cold_ms": times[0], "said": said}
    result["peak_rss_mb"] = peak_rss_mb()
    print(json.dumps(result))


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--one":
        a = json.loads(Path(sys.argv[2]).read_text())
        one(a["row"], a["picture"], a["display"], a["targets"], a["fovea_px"])
        return
    r = computer.request()
    device, app = computer.need(r, "device"), computer.need(r, "app")
    tree, _ = read_tree(device, app)
    found = controls(tree, set(r.get("roles") or ROLES))
    if not found:
        computer.refuse(f"{app} on {device.get('id')} shows no labelled controls in its accessibility tree")
    k = min(len(found), r.get("targets", 12))
    targets = [found[int(i * len(found) / k)] for i in range(k)]
    display = next((d for d in tree.get("displays", []) if d.get("main")), tree.get("displays", [{}])[0])

    # Tier 1: the tree, read again per step as an acting loop would, and the label matched. No model.
    times, hits = [], []
    for t in targets:
        t0 = time.perf_counter()
        fresh, _ = read_tree(device, app)
        match = next((c for c in controls(fresh, set(r.get("roles") or ROLES)) if c["label"].lower() == t["label"].lower()), None)
        times.append(ms(t0))
        hits.append(bool(match and inside((match["frame"]["x"] + match["frame"]["width"] / 2,
                                           match["frame"]["y"] + match["frame"]["height"] / 2), t["frame"])))
    tiers = {"accessibility-tree": {**stats(times, hits), "model": None, "peak_rss_mb": None,
                                    "note": "each step reads the whole tree again through the device's tree command"}}

    scratch = computer.reported("SCRATCH")
    scratch.mkdir(parents=True, exist_ok=True)
    picture, job = scratch / "screen.png", scratch / "grounding-job.json"
    t0 = time.perf_counter()
    subprocess.run(fill(device["capture"], path=str(picture)), check=True, timeout=60)
    capture_ms = ms(t0)
    try:
        for row in computer.need(r, "candidates"):
            job.write_text(json.dumps({"row": row, "picture": str(picture), "display": display, "targets": targets,
                                       "fovea_px": r.get("fovea_px", 448)}))
            done = subprocess.run([sys.executable, "-I", __file__, "--one", str(job)], capture_output=True, text=True)
            try:
                tiers[row["id"]] = json.loads((done.stdout.strip().splitlines() or [""])[-1])
            except ValueError:
                tiers[row["id"]] = {"error": (done.stderr or done.stdout)[-800:]}
            if done.returncode and "error" not in tiers[row["id"]]:
                tiers[row["id"]] = {"error": (done.stderr or done.stdout)[-800:]}
    finally:
        picture.unlink(missing_ok=True)
        job.unlink(missing_ok=True)
    computer.answer({"device": device.get("id"), "app": app, "measured_at": time.strftime("%Y-%m-%d %H:%M %Z"),
                     "load_average": round(os.getloadavg()[0], 2), "capture_ms": capture_ms,
                     "controls_in_tree": len(found), "targets": [t["label"] for t in targets], "tiers": tiers})


if __name__ == "__main__":
    main()
