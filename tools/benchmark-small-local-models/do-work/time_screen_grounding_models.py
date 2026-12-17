"""Time each way of finding a named control on a screen, cheapest first, on the device the request names.

Tier 1 needs no model: read the accessibility tree and match the label. Tier 2 asks a small GUI-grounding vision model
for a point, on the whole frame and on a foveated crop (only `fovea_px` square around where the caller looks: the
pointer or the changed region). The truth is the tree itself: each labelled control's frame; a point inside it is a hit.

Request (one JSON object, from the file named first or standard input):
  device       { id, tree: argv, capture: argv }  the commands that read this device. `tree` prints the
               accessibility tree as JSON with `elements` [{ role, title|description|value, frame: {x,y,width,height} }]
               and `displays`; `capture` writes a PNG of the main display to {path}. Any device that can give these
               (this Mac, a phone, another computer through the engine) is measured the same way. With `tree_serve`
               (argv of a reader answering one JSON request per line) and optional `tree_request` (its request JSON,
               {app} filled), the tree is also timed from one long-lived reader, whole and changes only. With
               `element_request` (a request JSON with {app}, {role} and {name}), that reader is also timed reading
               one control by role and name, first and again. With `push` ({ watch: request JSON, changes: [request] },
               such as tools/drive-the-screen/native/screen-reader set on a stand-in app), it is timed from each change
               the app took (done_at_ms) to the change being pushed, with nobody asking.
  app          the app whose tree is read (its name or bundle id, passed to `tree` as {app})
  roles        the roles that count as controls (default AXButton, AXTextField, AXCheckBox, AXPopUpButton, AXLink,
               AXMenuButton, AXRadioButton, AXTab)
  targets      how many labelled controls to ask for (default 12, spread over the list)
  candidates   [{ id, runner, model, ... }]  runner transformers-vl (a model that writes a point: prompt with {target},
               coordinates pixels | thousandths, max_pixels) or decision-bbox (one forward pass answers a box for every
               label, such as Valen-Decision; prompt is the words beside the picture). A decision-bbox row is also asked
               for every target at once (all_at_once: the pass's ms divided by its targets).
  fovea_px     the side of the foveated crop in screen pixels (default 448)
  scratch      the folder this computer keeps scratch work in (or SCRATCH); the picture is kept there for the run
               and removed at the end.

Answer: { result: { device, tiers: { accessibility-tree: {...}, <candidate>: { full: {...}, fovea: {...} } } } } with
ms_per_step p50/p95, steps_per_second, hit_rate, peak_rss_mb, load_ms. Each candidate runs in a process of its own.
"""
import json
import os
import queue
import resource
import statistics
import subprocess
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "read-data"))
import computer  # noqa: E402

ROLES = ["AXButton", "AXTextField", "AXCheckBox", "AXPopUpButton", "AXLink", "AXMenuButton", "AXRadioButton", "AXTab"]


# Every picture of a device's screen is masked on this computer before any model sees it, by the one masker
# (tools/look-at-screen) with the one secret list (tools/read-what-is-on-screen secret_patterns). A mask that fails
# raises, so no candidate is asked about an unmasked picture.
TOOLS = Path(__file__).resolve().parents[2]
MASKER = TOOLS / "look-at-screen" / "do-work" / "mask-secrets-in-a-picture.js"
MASK_RULES = json.loads((TOOLS / "look-at-screen" / "read-data" / "rules.json").read_text())["mask"]
SECRET_PATTERNS = json.loads((TOOLS / "look-at-screen" / MASK_RULES["secret_patterns_from"]).read_text())["secret_patterns"]


def mask_secrets(picture, scratch):
    request = scratch / "mask-request.json"
    request.write_text(json.dumps({"pictures": [str(picture)], "patterns": SECRET_PATTERNS,
                                   "level": MASK_RULES["level"], "pad": MASK_RULES["pad"]}))
    try:
        done = subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", str(MASKER), str(request)],
                              capture_output=True, text=True, timeout=60, check=True)
    finally:
        request.unlink(missing_ok=True)
    return json.loads(done.stdout)["masked"][0]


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


def resident_tree_tier(device, app, targets, roles):
    """The tree from one long-lived reader (`tree_serve`: argv of a program answering one JSON request per line, such as
    tools/drive-the-screen/read-data/screen-driver.js serve): each step is one line out and one line back, with no program
    start. Each target is read whole once, then asked again for changes only; the answer sizes stand in for tokens."""
    reader = subprocess.Popen(fill(device["tree_serve"], app=app), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
    request = json.loads(device.get("tree_request", "{}").replace("{app}", app)) if device.get("tree_request") else {"command": "read", "app": app}

    # A reader that pushes changes writes them as their own lines ({"pushed": ...}), at any time. One thread takes every
    # line as it comes: a push is kept with when it arrived, any other line is the answer to the request in flight.
    answers, pushes = queue.Queue(), []

    def take_lines():
        for line in reader.stdout:
            got = json.loads(line)
            if "pushed" in got:
                pushes.append({**got["pushed"], "arrived_at_ms": time.time() * 1000})
            else:
                answers.put((got, line))
        answers.put(None)

    threading.Thread(target=take_lines, daemon=True).start()

    def ask(extra, whole=None):
        t0 = time.perf_counter()
        reader.stdin.write(json.dumps(whole if whole is not None else {**request, **extra}) + "\n")
        reader.stdin.flush()
        got = answers.get(timeout=60)
        if got is None:
            computer.refuse("the device's tree_serve reader ended without an answer")
        return got[0], ms(t0), len(got[1])

    try:
        ask({})  # the program's own start, paid once and not counted
        times, change_times, hits, full_sizes, change_sizes = [], [], [], [], []
        for t in targets:
            tree, took, size = ask({})
            match = next((c for c in controls(tree, roles) if c["label"].lower() == t["label"].lower()), None)
            times.append(took)
            full_sizes.append(size)
            hits.append(bool(match and inside((match["frame"]["x"] + match["frame"]["width"] / 2,
                                               match["frame"]["y"] + match["frame"]["height"] / 2), t["frame"])))
            _, took, size = ask({"changes": True})
            change_times.append(took)
            change_sizes.append(size)
        tier = {**stats(times, hits), "model": None, "changes_only_ms_p50": round(statistics.median(change_times), 3),
                "full_answer_bytes_p50": statistics.median(full_sizes), "changes_answer_bytes_p50": statistics.median(change_sizes),
                "approx_tokens_full": round(statistics.median(full_sizes) / 4), "approx_tokens_changes": round(statistics.median(change_sizes) / 4),
                "note": "one reader process for every step; tokens are answer bytes / 4"}
        if device.get("element_request"):
            tier["one_element"] = one_element_reads(device["element_request"], app, targets, ask)
        if device.get("push"):
            tier["pushed_changes"] = pushed_changes(device["push"], app, ask, pushes)
        return tier
    finally:
        reader.stdin.close()
        reader.wait(timeout=30)


def template(text, **values):
    for key, value in values.items():
        text = text.replace("{" + key + "}", json.dumps(value)[1:-1])
    return json.loads(text)


def one_element_reads(element_request, app, targets, ask):
    """One control read by its role and name (`element_request`, a request JSON with {app}, {role} and {name} filled),
    asked twice per target: the first answer searches the tree, the second is the repeat a loop makes."""
    first, again, hits = [], [], []
    for t in targets:
        for times in (first, again):
            got, took, _ = ask(None, template(element_request, app=app, role=t["role"], name=t["label"]))
            times.append(took)
        f = (got.get("found") or {}).get("frame")
        hits.append(bool(f and inside((f["x"] + f["width"] / 2, f["y"] + f["height"] / 2), t["frame"])))
    return {"first_ms_p50": round(statistics.median(first), 3), "first_ms_p95": round(sorted(first)[max(0, int(len(first) * 0.95) - 1)], 3),
            "repeat_ms_p50": round(statistics.median(again), 3), "repeat_ms_p95": round(sorted(again)[max(0, int(len(again) * 0.95) - 1)], 3),
            "hit_rate": round(sum(hits) / len(hits), 3), "n": len(hits)}


def pushed_changes(push, app, ask, pushes, wait_s=2.0):
    """How soon a change reaches the caller with nobody asking: `push.watch` (a request JSON, {app} filled) starts the
    reader's watcher; each of `push.changes` (request JSONs) makes one change and answers `done_at_ms`, the moment the
    app took it. pushed_ms is the app's notification time less done_at_ms; arrived_ms is when the line reached here."""
    got, _, _ = ask(None, template(push["watch"], app=app))
    if got.get("error"):
        return {"error": got["error"]}
    took, arrived, missed = [], [], 0
    for change in push["changes"]:
        pushes.clear()
        done, _, _ = ask(None, template(json.dumps(change), app=app))
        if done.get("error") or "done_at_ms" not in done:
            return {"error": done.get("error") or "the change answered no done_at_ms", "change": change}
        deadline = time.time() + wait_s
        while not pushes and time.time() < deadline:
            time.sleep(0.001)  # this caller waits; the reader itself polls nothing, the app calls it back
        if not pushes:
            missed += 1
            continue
        took.append(round(pushes[0]["at_ms"] - done["done_at_ms"], 3))
        arrived.append(round(pushes[0]["arrived_at_ms"] - done["done_at_ms"], 3))
    if not took:
        return {"error": "no change was pushed", "missed": missed}
    return {"pushed_ms_p50": statistics.median(took), "pushed_ms_max": max(took), "arrived_ms_p50": statistics.median(arrived),
            "arrived_ms_max": max(arrived), "n": len(took), "missed": missed, "polling": False}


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


def generating_locator(row):
    """A vision-language model that writes a point as text, one label per call: locate(image, labels) ->
    [(said, (x, y) in the image's pixels or None)]."""
    import re
    import torch
    from transformers import AutoModelForImageTextToText, AutoProcessor
    folder, device = str(computer.snapshot(row["model"])), computer.device()
    model = AutoModelForImageTextToText.from_pretrained(folder, dtype=torch.bfloat16).to(device).eval()
    processor = AutoProcessor.from_pretrained(folder)
    if row.get("max_pixels"):
        processor.image_processor.max_pixels = row["max_pixels"]
        processor.image_processor.size = {"longest_edge": row["max_pixels"], "shortest_edge": 3136}

    def one_label(image, target):
        messages = [{"role": "user", "content": [{"type": "image", "image": image},
                                                 {"type": "text", "text": row["prompt"].format(target=target)}]}]
        inputs = processor.apply_chat_template(messages, add_generation_prompt=True, tokenize=True, return_dict=True,
                                               return_tensors="pt").to(device)
        with torch.no_grad():
            out = model.generate(**inputs, max_new_tokens=row.get("max_new_tokens", 24), do_sample=False,
                                 stop_strings=row.get("stop", ["}"]), tokenizer=processor.tokenizer)
        text = processor.batch_decode(out[:, inputs["input_ids"].shape[1]:], skip_special_tokens=True)[0]
        nums = [float(n) for n in re.findall(r"-?\d+(?:\.\d+)?", text)[:2]]
        if len(nums) < 2:
            return text, None
        if row.get("coordinates") == "thousandths":
            return text, (nums[0] / 1000 * image.width, nums[1] / 1000 * image.height)
        grid = inputs["image_grid_thw"][0].tolist()  # t, h, w in patches before merging: the resized picture the model saw
        patch = processor.image_processor.patch_size
        return text, (nums[0] / (grid[2] * patch) * image.width, nums[1] / (grid[1] * patch) * image.height)

    return (lambda image, labels: [one_label(image, label) for label in labels]), False


def decision_locator(row):
    """A single-pass decision model with a box head (Valen-Decision): every label is one bbox question of one forward
    pass, answered as a box and a point normalised to the picture."""
    import base64
    import io
    import torch
    from transformers import AutoModel
    device = computer.device()
    model = AutoModel.from_pretrained(str(computer.snapshot(row["model"])), trust_remote_code=True, dtype="auto",
                                      attn_implementation="sdpa").to(device).eval()

    def locate(image, labels):
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        url = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()
        body = {"input": [{"role": "user", "content": [{"type": "input_image", "image_url": url},
                                                       {"type": "input_text", "text": row.get("prompt", "A computer screen.")}]}],
                "questions": [{"name": f"t{i}", "type": "bbox", "instructions": label} for i, label in enumerate(labels)]}
        with torch.no_grad():
            answers = model.predict(body)["answers"]
        out = []
        for answer in answers:
            point = answer.get("point")
            out.append((json.dumps({k: answer.get(k) for k in ("bbox", "point", "confidence")}),
                        (point[0] * image.width, point[1] * image.height) if point else None))
        return out

    return locate, True


LOCATORS = {"transformers-vl": generating_locator, "decision-bbox": decision_locator}


def one(row, picture, display, targets, fovea_px):
    """In a child process: one vision candidate over every target, on the whole frame and on a fovea, one label per
    step; a model that answers many labels in one pass is also asked for all of them at once (all_at_once)."""
    from PIL import Image
    make = LOCATORS.get(row.get("runner"))
    if make is None:
        computer.refuse(f"runner {row.get('runner')!r} of {row.get('id')} is not one of {', '.join(LOCATORS)}")
    t0 = time.perf_counter()
    locate, many_at_once = make(row)
    load = ms(t0)
    shot = Image.open(picture).convert("RGB")
    scale = shot.width / display["width"]  # picture pixels per screen point

    def score(said_points, offsets):
        hits, said = [], []
        for t, (text, xy), (ox, oy) in zip(targets, said_points, offsets):
            point = None if xy is None else ((xy[0] + ox) / scale + display["x"], (xy[1] + oy) / scale + display["y"])
            hits.append(bool(point and inside(point, t["frame"], pad=4)))
            said.append({"target": t["label"], "said": text, "point": point})
        return hits, said

    result = {"load_ms": load}
    for mode in ("full", "fovea"):
        times, answers, offsets = [], [], []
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
            answers += locate(image, [t["label"]])
            times.append(ms(t0))
            offsets.append((ox, oy))
        hits, said = score(answers, offsets)
        result[mode] = {**stats(times[1:] or times, hits), "cold_ms": times[0], "said": said}
    if many_at_once:
        times = []
        for _ in range(3):
            t0 = time.perf_counter()
            answers = locate(shot, [t["label"] for t in targets])
            times.append(ms(t0))
        hits, said = score(answers, [(0, 0)] * len(targets))
        result["all_at_once"] = {**stats([x / len(targets) for x in times], hits), "pass_ms": times,
                                 "targets_per_pass": len(targets), "said": said}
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
    if device.get("tree_serve"):
        tiers["accessibility-tree-resident"] = resident_tree_tier(device, app, targets, set(r.get("roles") or ROLES))

    scratch = computer.reported("SCRATCH")
    scratch.mkdir(parents=True, exist_ok=True)
    picture, job = scratch / "screen.png", scratch / "grounding-job.json"
    t0 = time.perf_counter()
    subprocess.run(fill(device["capture"], path=str(picture)), check=True, timeout=60)
    capture_ms = ms(t0)
    t0 = time.perf_counter()
    masked = mask_secrets(picture, scratch)
    mask_ms = ms(t0)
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
                     "mask_ms": mask_ms, "masked_lines": len(masked["boxes"]),
                     "controls_in_tree": len(found), "targets": [t["label"] for t in targets], "tiers": tiers})


if __name__ == "__main__":
    main()
