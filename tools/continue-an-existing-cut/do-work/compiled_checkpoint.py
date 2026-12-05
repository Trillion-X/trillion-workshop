"""Resume a completed, pinned layout without running its planner or word timer again.

The owner supplies data pins and three bounded picture operations: a proven full
fit for an entire recording, exact prior-picture holds, and a picture replacement
already accepted in the plan. Audio, cut clocks and graphic events are preserved.
All local inputs used by the compiled edit are copied and pinned before rendering.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
from fractions import Fraction
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit

LIMIT = 32 * 1024 * 1024
DEPENDENCY_LIMIT = 128 * 1024 * 1024
IDENTITY = re.compile(r"1f:[0-9a-f]{64}")
HASH = re.compile(r"[0-9a-f]{64}")
LUT = re.compile(r"lut3d=file=([^,]+)")
TREATMENT = ("reframe", "crop", "crop_rect", "grade", "grade_encoding", "grade_lut_ref",
             "shot_match", "sharpen", "transfer", "gamut", "matrix", "matrix_from", "range", "bits")
ENCODING = ("grade_encoding", "transfer", "gamut", "matrix", "matrix_from", "range", "bits")


def refuse(message):
    raise ValueError(message)


def fields(value, allowed, where):
    if not isinstance(value, dict) or set(value) - set(allowed):
        refuse(f"{where} has unsupported fields or is not an object")


def absolute(value):
    if not isinstance(value, str) or not Path(value).is_absolute() or ".." in Path(value).parts or any(c in value for c in "\0\n\r"):
        refuse("Expected an absolute path without traversal")
    return Path(value)


def raw(path, limit=LIMIT):
    path = absolute(str(path))
    before = path.resolve(strict=True)
    if not before.is_file() or before.stat().st_size > limit:
        refuse(f"Expected a bounded input file: {path}")
    content = before.read_bytes()
    if len(content) > limit or path.resolve(strict=True) != before:
        refuse(f"An input changed while reading it: {path}")
    return content


def evidence(path, content=None):
    if content is not None:
        return {"path": str(path), "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}
    path = absolute(str(path))
    before = path.resolve(strict=True)
    if not before.is_file() or before.stat().st_size > 8 * 1024 ** 3:
        refuse("A captured artifact exceeds the bounded checkpoint receipt size")
    digest, size = hashlib.sha256(), 0
    with before.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            size += len(chunk)
            digest.update(chunk)
    if path.resolve(strict=True) != before or before.stat().st_size != size:
        refuse("An artifact changed while it was hashed")
    return {"path": str(path), "bytes": size, "sha256": digest.hexdigest()}


def pinned(pin):
    fields(pin, ("path", "bytes", "sha256"), "file pin")
    if not isinstance(pin.get("bytes"), int) or pin["bytes"] < 1 or not HASH.fullmatch(pin.get("sha256", "")):
        refuse("Every file needs its positive byte count and raw SHA256")
    content = raw(pin["path"], DEPENDENCY_LIMIT)
    if evidence(pin["path"], content) != pin:
        refuse(f"Pinned input changed: {pin['path']}")
    return content


def canonical(value):
    # JSON.stringify has one numeric type and writes integral floats as integers.
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, list):
        return [canonical(x) for x in value]
    if isinstance(value, dict):
        return {k: canonical(value[k]) for k in sorted(value)}
    return value


def json_sha(value):
    return hashlib.sha256(json.dumps(canonical(value), ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def json_pin(pin):
    value = json.loads(raw(pin["path"]))
    if json_sha(value) != pin["json_sha256"]:
        refuse(f"Pinned JSON changed: {pin['path']}")
    return value


def write_new(path, content):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as stream:
        stream.write(content)
    if raw(path, DEPENDENCY_LIMIT) != content:
        refuse(f"Copy readback failed: {path}")


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()


def frame_rate(value):
    if isinstance(value, list) and len(value) == 2:
        value = str(value[0]) + "/" + str(value[1])
    if not isinstance(value, (str, int)) or isinstance(value, bool) or not re.fullmatch(r"[0-9]+(?:/[0-9]+)?", str(value)):
        refuse("The checkpoint needs its exact positive rational frame rate")
    try:
        fps = Fraction(str(value))
    except (ValueError, ZeroDivisionError):
        refuse("The checkpoint frame rate is invalid")
    if fps <= 0:
        refuse("The checkpoint frame rate must be positive")
    return float(fps)


def plain_child(root, original):
    original = absolute(str(original))
    root = absolute(str(root))
    if not original.is_dir() or original.is_symlink() or not root.is_relative_to(original / "revisions") or root.exists():
        refuse("A checkpoint requires a new child of the original run's revisions folder")
    # Existing ancestors below the trusted run root must be plain directories, not aliases elsewhere.
    for parent in [root, *root.parents]:
        if parent == original:
            break
        if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
            refuse("A checkpoint destination has a symlink or non-directory ancestor")
    if not root.resolve().is_relative_to(original.resolve() / "revisions"):
        refuse("A checkpoint destination leaves its original run after resolution")
    return root


def file_source(value):
    """An identity and its route; only old loopback Files URLs may be reopened."""
    if isinstance(value, str):
        match = re.fullmatch(r"(1f:[0-9a-f]{64})(/audio)?", value)
        if match:
            return match[1], match[2] or ""
    url = urlsplit(value or "")
    parts = unquote(url.path).strip("/").split("/")
    suffix = "/audio" if parts[-1:] == ["audio"] else ""
    identity = parts[-2] if suffix and len(parts) > 1 else parts[-1]
    if (url.scheme != "http" or url.hostname != "127.0.0.1" or url.username or url.password
            or url.query or url.fragment or not IDENTITY.fullmatch(identity)):
        refuse("Only an existing Files identity or bounded loopback Files route can be reopened")
    return identity, suffix


def local_dependencies(edit):
    """Only file dependencies actually named by the sealed EDL, excluding generated overlay outputs."""
    generated = {row["source_path"] for row in edit.get("video_overlays", [])}
    generated_sound = set()
    for overlay in generated:
        sound = str(Path(overlay).with_name("sound.wav"))
        if any(row.get("artifact") == sound for row in edit.get("audio_graph", {}).get("narration", [])):
            generated_sound.add(sound)
    found = set()
    for clip in edit["spine"]["segments"]:
        found.update(LUT.findall(clip.get("grade", "")))
        if clip.get("grade_lut_ref"):
            refuse("An external grade_lut_ref needs an explicit compiler before this checkpoint can continue")
    for row in edit.get("audio_graph", {}).get("narration", []):
        source = row.get("artifact")
        if source in generated_sound:
            continue
        if isinstance(source, str) and source.startswith("/"):
            found.add(str(absolute(source)))
        else:
            file_source(source)
    return sorted(found), generated, generated_sound


def numeric_lut(content):
    lines = []
    for line in content.decode().splitlines():
        line = line.strip()
        if not line or line.startswith(("#", "TITLE")):
            continue
        parts = line.split()
        try:
            values = [float(x) for x in parts]
        except ValueError:
            lines.append(line)
        else:
            if not all(math.isfinite(v) for v in values):
                refuse("A LUT contains a non-finite value")
            lines.append(json.dumps(values, separators=(",", ":")))
    return hashlib.sha256("\n".join(lines).encode()).hexdigest()


def grade_signature(clip, dependencies):
    return LUT.sub(lambda m: "lut3d=grid:" + numeric_lut(dependencies[m[1]]), clip.get("grade", ""))


def treatment_from(target, source):
    for key in TREATMENT:
        target.pop(key, None)
        if key in source:
            target[key] = copy.deepcopy(source[key])


def picture_corrections(edit, framing, plan, full_fits, replacements, dependencies, fps):
    """Pure bounded edit correction; never changes an audio placement or a cut frame count."""
    out = copy.deepcopy(edit)
    clips = out["spine"]["segments"]
    original = {c["id"]: c for c in edit["spine"]["segments"]}
    if len(original) != len(clips) or out["spine"].get("transitions"):
        refuse("This checkpoint requires distinct picture ids and no transitions")
    for clip in clips:
        if clip.get("kind") != "clip" or any(k in clip for k in ("speed", "speed_ramp", "ken_burns")):
            refuse("Unsupported temporal picture operation in compiled checkpoint")
        if not isinstance(clip.get("frames"), int) or isinstance(clip["frames"], bool) or clip["frames"] < 1:
            refuse("Every picture requires its exact frame count")
        identity, route = file_source(clip["source"])
        if route:
            refuse("A picture cannot use the sound-only Files route")
        clip["source"] = identity
    measured = {c["id"]: c for c in framing["clips"]}
    corrections, common = [], {}
    for rule in full_fits:
        fields(rule, ("recording", "anchor_clip"), "full_fit_recordings item")
        recording, anchor_id = rule["recording"], rule["anchor_clip"]
        if not IDENTITY.fullmatch(recording) or recording in common or anchor_id not in original:
            refuse("A full-fit decision needs one distinct recording and its existing anchor picture")
        anchor = original[anchor_id]
        proof = measured.get(anchor_id) or {}
        candidates = proof.get("candidates") or []
        if (file_source(anchor["source"])[0] != recording or proof.get("source") != recording
                or anchor.get("crop") or anchor.get("crop_rect") or anchor.get("still")
                or (anchor.get("reframe") or {}).get("track")
                or (anchor.get("reframe") or {}).get("fill_mode") in (None, "", "crop")
                or not proof.get("frames_measured") or not candidates):
            refuse("The full-fit anchor must retain its measured complete original picture")
        for candidate in candidates:
            extent, window = candidate.get("extent"), candidate.get("window")
            if (candidate.get("fits") is not False or not extent or not window
                    or not (extent[2] - extent[0] > window[2] or extent[3] - extent[1] > window[3])):
                refuse("Full fit needs measured proof that no candidate window can contain the anchor's complete extent")
        member_ids = []
        for clip in clips:
            proof_row = measured.get(clip["id"]) or {}
            restored = False
            if clip["source"] != recording:
                up = (clip.get("framing") or {}).get("upscaled") or {}
                if not up or proof_row.get("source") != recording:
                    continue
                span = up.get("from")
                if (up.get("identity") != clip["source"] or not isinstance(span, list) or len(span) != 2
                        or span != [proof_row.get("start_s"), proof_row.get("end_s")]
                        or clip.get("in") != 0 or abs(clip.get("out", -1) - (span[1] - span[0])) > 1e-6
                        or abs(clip["frames"] / fps - (span[1] - span[0])) > 1e-6):
                    refuse("An upscaled picture lacks an exact original-source window mapping")
                audio_proof = any(p.get("recording", {}).get("identity") == recording
                                  and abs(p["recording"].get("in", -1) - span[0]) < 1e-6
                                  and abs(p.get("secs", -1) - (span[1] - span[0])) < 1e-6
                                  for row in edit.get("audio_graph", {}).get("narration", [])
                                  for p in row.get("picture_over", []))
                if not audio_proof:
                    refuse("The original narration placement does not corroborate the restored picture window")
                clip.update(source=recording, **{"in": span[0], "out": span[1]})
                corrections.append({"operation": "restore_original_window", "clip": clip["id"],
                                    "from_identity": up["identity"], "recording": recording, "window": span})
                restored = True
            if not clip.get("still") and not restored and (grade_signature(clip, dependencies) != grade_signature(anchor, dependencies)
                    or any(clip.get(k) != anchor.get(k) for k in ENCODING)):
                refuse("Raw spans have different numeric looks or colour encodings; a framing continuation cannot silently regrade them")
            treatment_from(clip, anchor)
            clip["framing"] = {"layout": None, "scope": "recording", "recording": recording,
                               "why": "One full fit for this recording: the pinned anchor's complete measured extent exceeds every allowed crop."}
            member_ids.append(clip["id"])
        common[recording] = {"anchor": anchor_id, "members": member_ids, "candidates": copy.deepcopy(candidates), "proof": proof}
        corrections.append({"operation": "recording_full_fit", "recording": recording, "anchor": anchor_id, "clips": member_ids})
    for replacement in replacements:
        fields(replacement, ("key", "from", "to", "why"), "picture replacement")
        if (plan.get("sources", {}).get(replacement["key"]) != replacement["from"]
                or not IDENTITY.fullmatch(replacement["to"]) or not replacement.get("why")):
            refuse("A picture replacement must name an existing plan source and a reviewed replacement identity")
        changed = []
        for clip in clips:
            if clip["source"] == replacement["from"]:
                clip["source"] = replacement["to"]
                changed.append(clip["id"])
        if not changed:
            refuse("The requested picture replacement has no matching compiled picture")
        corrections.append({"operation": "replace_picture_only", **replacement, "clips": changed, "audio_unchanged": True})
    for index, clip in enumerate(clips):
        if not clip.get("still"):
            continue
        if not index or clips[index - 1].get("still"):
            refuse("A hold must follow an actual moving picture")
        previous = clips[index - 1]
        if "out" not in previous or abs(clip["still"]["at"] - (previous["out"] - 1 / fps)) > 0.001:
            refuse("The existing hold is not the preceding picture's exact last-frame time")
        clip["source"] = previous["source"]
        treatment_from(clip, previous)
        clip["framing"] = copy.deepcopy(previous.get("framing") or {})
        clip["framing"]["same_as"] = previous["id"]
        corrections.append({"operation": "inherit_previous_picture", "clip": clip["id"], "previous": previous["id"]})
    if out.get("audio_graph") != edit.get("audio_graph"):
        refuse("A picture correction changed audio")
    for clip in clips:
        old = original[clip["id"]]
        if any(clip.get(k) != old.get(k) for k in ("id", "kind", "frames", "still", "muted")):
            refuse("A picture correction changed a cut frame count or hold time")
    return out, corrections, common


def replace_paths(value, mapping):
    if isinstance(value, list):
        return [replace_paths(v, mapping) for v in value]
    if isinstance(value, dict):
        return {k: replace_paths(v, mapping) for k, v in value.items()}
    if isinstance(value, str):
        if value in mapping:
            return mapping[value]
        return LUT.sub(lambda m: "lut3d=file=" + mapping.get(m[1], m[1]), value)
    return value


def settings_inputs(settings):
    fields(settings, ("version", "source_job", "revision_root", "framing_rule", "layout", "dependencies",
                      "full_fit_recordings", "picture_replacements", "missing_inputs"), "checkpoint settings")
    if settings.get("version") != 1:
        refuse("Unsupported compiled-checkpoint settings version")
    job = settings["source_job"]
    req, plan = json_pin(job["request"]), json_pin(job["plan"])
    if req.get("made_by_run") != job["run"] or plan.get("slug") != job["slug"]:
        refuse("The source job does not retain the original workflow run and plan")
    root = plain_child(settings["revision_root"], req["scratch"])
    fields(settings["layout"], ("edit", "timeline", "words", "spec", "framing"), "layout")
    if set(settings["layout"]) != {"edit", "timeline", "words", "spec", "framing"}:
        refuse("Pin the exact edit, timeline, cut words, graphics spec and framing checkpoint")
    expected = {k: str(Path(req["folders"]["work"]) / job["slug"] / f"{k}.json") for k in ("edit", "timeline", "words", "framing")}
    expected["spec"] = str(Path(req["folders"]["specs"]) / (job["slug"] + ".json"))
    if any(pin["path"] != expected[name] for name, pin in settings["layout"].items()):
        refuse("The checkpoint files must be the source job's actual saved layout")
    content = {pin["path"]: pinned(pin) for pin in settings["layout"].values()}
    docs = {name: json.loads(content[pin["path"]]) for name, pin in settings["layout"].items()}
    required, generated, generated_sound = local_dependencies(docs["edit"])
    if len(settings["dependencies"]) > 256 or len({p["path"] for p in settings["dependencies"]}) != len(settings["dependencies"]):
        refuse("Declare at most 256 distinct exact dependencies")
    if set(required) != {p["path"] for p in settings["dependencies"]}:
        refuse("Dependency pins must cover exactly the audio and LUT files referenced by the original compiled edit")
    for pin in settings["dependencies"]:
        content[pin["path"]] = pinned(pin)
    for pin in [job["request"], job["plan"], *job["supporting_json"]]:
        json_pin(pin)
        content[pin["path"]] = raw(pin["path"])
    if sum(map(len, content.values())) > 256 * 1024 * 1024:
        refuse("The declared local checkpoint exceeds its bounded capture size")
    missing = []
    for pin in settings["missing_inputs"]:
        fields(pin, ("path", "bytes", "sha256", "why"), "missing input")
        if (Path(pin["path"]).parent != Path(req.get("clips", {}).get("words_folder", ""))
                or not HASH.fullmatch(pin.get("sha256", "")) or not isinstance(pin.get("bytes"), int) or pin["bytes"] < 1
                or Path(pin["path"]).exists() or not pin.get("why")):
            refuse("Missing-input evidence must retain an absent source word file and its prior exact pin")
        missing.append({**pin, "exists": False, "recovered": False, "required_by": "source relayout, not this compiled checkpoint"})
    old_rule = req["rows"]["format"]["framing"]
    if ({k: v for k, v in settings["framing_rule"].items() if k not in ("scope", "scope_why")}
            != {k: v for k, v in old_rule.items() if k not in ("scope", "scope_why")}
            or settings["framing_rule"].get("scope") != "recording"):
        refuse("The reviewed framing rule may change only its scope and explanation")
    fps = frame_rate(docs["edit"]["encode"].get("fps"))
    edit, changes, common = picture_corrections(docs["edit"], docs["framing"], plan,
        settings["full_fit_recordings"], settings["picture_replacements"], content, fps)
    if abs(sum(c["frames"] for c in edit["spine"]["segments"]) / fps - docs["spec"]["duration_s"]) > 1e-6:
        refuse("The saved picture frame count and graphic clock disagree")
    return job, req, plan, docs, content, edit, changes, common, missing, generated, generated_sound, fps


def prepare_checkpoint(settings, out):
    job, req, plan, docs, content, edit, changes, common, missing, generated, sounds, fps = settings_inputs(settings)
    root, slug = Path(settings["revision_root"]), job["slug"]
    out = absolute(str(out))
    if out.resolve().is_relative_to(Path(req["scratch"]).resolve()) or not out.is_dir() or (out / "prepared-checkpoint.json").exists():
        refuse("Preparation needs its new external evidence folder")
    before = [evidence(path, data) for path, data in content.items()]
    mapping = {path: str(root / "inputs" / hashlib.sha256(data).hexdigest() / Path(path).name) for path, data in content.items()}
    # Keep the conventional grade directory so existing downstream audits retain their containment boundary.
    original_grade = Path(req["folders"]["work"]) / slug / "grade"
    for path in content:
        if Path(path).parent == original_grade:
            mapping[path] = str(root / "work" / slug / "grade" / Path(path).name)
    # Voice naming is part of the existing Plan interface; preserve its filenames.
    for path in content:
        if Path(path).parent == Path(req["voice"]["folder"]):
            mapping[path] = str(root / "voice" / Path(path).name)
    work = root / "work" / slug
    for old in generated | sounds:
        relative = Path(old).relative_to(Path(req["folders"]["work"]) / slug)
        mapping[old] = str(work / relative)
    derived = replace_paths(copy.deepcopy(req), mapping)
    derived["scratch"] = str(root)
    derived["plans"]["folder"] = str(root / "plans")
    derived["voice"]["folder"] = str(root / "voice")
    for key in ("work", "seen", "specs"):
        derived["folders"][key] = str(root / key)
    if derived["folders"].get("holds_log"):
        derived["folders"]["holds_log"] = str(root / "holds.json")
    derived["rows"]["format"]["framing"] = copy.deepcopy(settings["framing_rule"])
    accepted_plan = copy.deepcopy(plan)
    for replacement in settings["picture_replacements"]:
        accepted_plan["sources"][replacement["key"]] = replacement["to"]
    corrected = replace_paths(edit, mapping)
    for row in corrected.get("audio_graph", {}).get("narration", []):
        if not row["artifact"].startswith("/"):
            identity, suffix = file_source(row["artifact"])
            row["artifact"] = identity + suffix
    # Compare the entire audio graph after reversing only byte-verified relocation and stale URL rebinding.
    normalized_original = copy.deepcopy(docs["edit"]["audio_graph"])
    for row in normalized_original["narration"]:
        if not row["artifact"].startswith("/"):
            identity, suffix = file_source(row["artifact"])
            row["artifact"] = identity + suffix
    if replace_paths(corrected["audio_graph"], {v: k for k, v in mapping.items()}) != normalized_original:
        refuse("Dependency relocation changed an audio choice")
    new_framing = {"rule": copy.deepcopy(settings["framing_rule"]), "frame": docs["framing"]["frame"],
                   "clips": [], "checkpoint_evidence": settings["layout"]["framing"], "measured": docs["framing"].get("measured", [])}
    originals = {c["id"]: c for c in docs["framing"]["clips"]}
    for clip in corrected["spine"]["segments"]:
        recording = clip["source"]
        row = {"id": clip["id"], "source": recording, "recording": recording, "scope": "recording",
               "layout": (clip.get("framing") or {}).get("layout"), "start_s": clip.get("in", (clip.get("still") or {}).get("at")),
               "end_s": clip.get("out"), "why": "Derived from the pinned compiled checkpoint; cut timing is unchanged."}
        if clip.get("still"):
            row["same_as"] = clip["framing"]["same_as"]
        elif recording in common:
            decision = common[recording]
            row.update(candidates=copy.deepcopy(decision["candidates"]),
                       frames_measured=originals.get(clip["id"], {}).get("frames_measured", 0),
                       common_fit_proof={"anchor": decision["anchor"], "applies_to": decision["members"], "reason": "Every allowed candidate is smaller than the anchor's measured complete extent."})
        new_framing["clips"].append(row)
    files = {root / "request.json": encoded(derived), root / "plans" / f"{slug}.json": encoded(accepted_plan),
             work / "edit.json": encoded(corrected), work / "framing.json": encoded(new_framing),
             root / "checkpoint-settings.json": encoded(settings)}
    for key in ("timeline", "words"):
        files[work / f"{key}.json"] = content[settings["layout"][key]["path"]]
    files[root / "specs" / f"{slug}.json"] = content[settings["layout"]["spec"]["path"]]
    for source, data in content.items():
        files[Path(mapping[source])] = data
    for pin in before:
        pinned(pin)
    plain_child(root, req["scratch"])
    root.mkdir(parents=True, exist_ok=False)
    (root / "voice").mkdir(exist_ok=True)
    (root / "seen").mkdir(exist_ok=True)
    for path, data in files.items():
        write_new(path, data)
    for pin in before:
        pinned(pin)
    manifest = {"protocol": "compiled-cut-checkpoint/1", "run": job["run"], "slug": slug,
                "created_at": datetime.now(timezone.utc).isoformat(), "actor": os.environ.get("WF_ACTOR"),
                "source_job": job, "source_files": before, "missing_inputs": missing,
                "original_inputs_unchanged": True, "original_dependency_recovered": False,
                "changes": changes, "relocations": mapping, "seconds": docs["spec"]["duration_s"], "fps": fps,
                "frames": sum(c["frames"] for c in corrected["spine"]["segments"]),
                "audio_preserved": True, "timeline_preserved": True, "cut_words_preserved": True, "graphics_preserved": True,
                "files": [evidence(path, data) for path, data in files.items()],
                "generated_overlay": sorted(mapping[p] for p in generated), "optional_generated_sound": sorted(mapping[p] for p in sounds),
                "meaning": "Continuation from a completed compiled checkpoint. No source transcription, planning, timing, speech generation or relayout was performed. The missing earlier source-word input remains missing; it was not substituted."}
    manifest_path = root / "checkpoint-lineage.json"
    write_new(manifest_path, encoded(manifest))
    derived_job = {**copy.deepcopy(job), "request": {"path": str(root / "request.json"), "json_sha256": json_sha(derived)},
                   "plan": {"path": str(root / "plans" / f"{slug}.json"), "json_sha256": json_sha(accepted_plan)},
                   "supporting_json": [{"path": mapping[p["path"]], "json_sha256": p["json_sha256"]} for p in job["supporting_json"]],
                   "checkpoint": {"manifest": evidence(manifest_path)}}
    job_path = root / "continuation-job.json"
    write_new(job_path, encoded(derived_job))
    result = {"ok": True, "status": "checkpoint_prepared", "run": job["run"], "slug": slug,
            "job": derived_job, "job_file": evidence(job_path), "manifest": evidence(manifest_path),
            "seconds": manifest["seconds"], "frames": manifest["frames"], "changes": changes,
            "original_inputs_unchanged": True, "missing_inputs": missing, "render_started": False,
            "capture": [*manifest["files"], evidence(manifest_path), evidence(job_path)]}
    write_new(out / "prepared-checkpoint.json", encoded(result))
    return result


def verify_job(job):
    pin = job.get("checkpoint", {}).get("manifest")
    if not pin:
        refuse("A compiled render needs its immutable checkpoint manifest")
    manifest = json.loads(pinned(pin))
    if manifest.get("protocol") != "compiled-cut-checkpoint/1" or manifest["run"] != job["run"] or manifest["slug"] != job["slug"]:
        refuse("The checkpoint lineage belongs to another job")
    req = json_pin(job["request"])
    json_pin(job["plan"])
    root = Path(req["scratch"])
    if root.is_symlink() or not root.is_dir() or not Path(pin["path"]).resolve().is_relative_to(root.resolve()):
        refuse("The checkpoint lineage must stay in its revision")
    for file in manifest["files"]:
        if not Path(file["path"]).is_relative_to(root) or not Path(file["path"]).resolve().is_relative_to(root.resolve()):
            refuse("A captured checkpoint file leaves the revision")
        pinned(file)
    if manifest.get("audio_preserved") is not True or manifest.get("graphics_preserved") is not True:
        refuse("The checkpoint does not preserve its compiled audio and graphics")
    runtime_revision_inputs(job, manifest)
    return manifest


def runtime_revision_inputs(job, manifest):
    """An explicit minimal-source receipt may change the runtime, never captured editorial data."""
    req = json_pin(job["request"])
    captured_path = Path(req["scratch"]) / "continuation-job.json"
    captured = json.loads(raw(captured_path))
    revision = job.get("runtime_revision")
    if not revision:
        if captured.get("runtime") != job.get("runtime"):
            refuse("A different compiled-checkpoint runtime requires its reviewed source-revision receipt")
        return []
    receipt = json.loads(pinned(revision))
    if (receipt.get("protocol") != "minimal-cut-runtime-source/1" or receipt.get("phase") != "verify"
            or receipt.get("no_other_production_changes") is not True
            or receipt.get("sources_timing_and_filters_unchanged") is not True
            or receipt.get("original_runtime") != captured.get("runtime") or receipt.get("runtime") != job.get("runtime")
            or receipt.get("checkpoint") != job["checkpoint"]["manifest"]
            or receipt.get("captured_job") != evidence(captured_path)
            or receipt.get("captured_inputs") != [*manifest["files"], job["checkpoint"]["manifest"], evidence(captured_path)]):
        refuse("The runtime revision does not preserve this exact captured checkpoint and original runtime")
    old, new = receipt["original_runtime"], receipt["runtime"]
    if {k: v for k, v in old.items() if k != "workshop"} != {k: v for k, v in new.items() if k != "workshop"}:
        refuse("A source revision may only select a reviewed Workshop successor, not change its interpreter or environment")
    old_root, new_root = absolute(old["workshop"]), absolute(new["workshop"])
    if old_root.resolve() == new_root.resolve():
        refuse("A runtime revision must preserve its original source in a distinct checkout")
    def git(root, args):
        result = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, timeout=30)
        if result.returncode:
            refuse("Could not verify the reviewed runtime's immutable Git source")
        return result.stdout.strip()
    for root, commit in ((old_root, receipt.get("base_commit")), (new_root, receipt.get("commit"))):
        if not re.fullmatch("[0-9a-f]{40}", str(commit)) or git(root, ["rev-parse", "HEAD"]) != commit:
            refuse("A runtime checkout no longer names its reviewed commit")
        flags = git(root, ["ls-files", "-v"]).splitlines()
        if len(flags) > 200000 or any(not line.startswith("H ") for line in flags):
            refuse("A reviewed runtime has hidden or unsupported Git index flags")
        if git(root, ["diff", "--name-only", "HEAD", "--"]):
            refuse("A reviewed runtime checkout has uncommitted source changes")
    changed = git(new_root, ["diff", "--name-only", receipt["base_commit"], receipt["commit"]]).splitlines()
    if sorted(changed) != sorted(receipt.get("all_repository_changes", [])):
        refuse("The runtime's actual changed source set differs from its reviewed receipt")
    changes = receipt.get("production_changes")
    if not isinstance(changes, list) or not 1 <= len(changes) <= 64:
        refuse("A runtime revision must declare its bounded production-source changes")
    inputs, declared = [revision], set()
    for change in changes:
        fields(change, ("path", "before", "after"), "runtime source change")
        relative = Path(change.get("path", ""))
        if relative.is_absolute() or ".." in relative.parts or not relative.parts or str(relative) in declared:
            refuse("Runtime source changes need distinct repository-relative paths")
        declared.add(str(relative))
        for root, key in ((old_root, "before"), (new_root, "after")):
            pin = change[key]
            path = root / relative
            if pin["path"] != str(path) or not path.resolve().is_relative_to(root.resolve()):
                refuse("A runtime source pin leaves its reviewed checkout")
            pinned(pin)
            inputs.append(pin)
    if not declared.issubset(changed) or any(not (path.startswith("checks/") or "/test/" in path or "/tests/" in path) for path in set(changed) - declared):
        refuse("The revision contains an undeclared production-source change")
    edit_path = Path(req["folders"]["work"]) / job["slug"] / "edit.json"
    edit = json.loads(raw(edit_path))
    if receipt.get("edit") != evidence(edit_path) or receipt.get("frames") != sum(clip["frames"] for clip in edit["spine"]["segments"]):
        refuse("The runtime receipt does not bind the exact preserved cut clock and edit")
    return inputs


def checkpoint_inputs(job):
    """The only out-of-storyboard artifacts allowed in a checkpoint's keep list."""
    manifest = verify_job(job)
    req = json_pin(job["request"])
    path = Path(req["scratch"]) / "continuation-job.json"
    captured = json.loads(raw(path))
    expected = copy.deepcopy(job)
    expected.pop("storyboard", None)
    expected.pop("sample_recovery", None)
    expected.pop("runtime_revision", None)
    expected["runtime"] = captured["runtime"]
    expected["checkpoint"] = {"manifest": job["checkpoint"]["manifest"]}
    if captured != expected:
        refuse("The captured continuation job differs from its current immutable input binding")
    storyboard_receipt = job["checkpoint"].get("storyboard")
    if storyboard_receipt:
        pinned(storyboard_receipt)
    return [*manifest["files"], job["checkpoint"]["manifest"], evidence(path), *runtime_revision_inputs(job, manifest),
            *([storyboard_receipt] if storyboard_receipt else [])]


def bind_streams(edit, req, streams):
    out = copy.deepcopy(edit)
    wanted = [file_source(c["source"])[0] for c in out["spine"]["segments"]]
    for row in out.get("audio_graph", {}).get("narration", []):
        if not row["artifact"].startswith("/"):
            wanted.append(file_source(row["artifact"])[0])
    urls = streams.urls_for(req, wanted)
    for clip in out["spine"]["segments"]:
        identity, suffix = file_source(clip["source"])
        clip["source"] = urls[identity] + suffix
    for row in out.get("audio_graph", {}).get("narration", []):
        if not row["artifact"].startswith("/"):
            identity, suffix = file_source(row["artifact"])
            # Preserve /audio as the same indexed sound representation; never substitute a picture road silently.
            row["artifact"] = urls[identity] + suffix
    return out


def saved_renderer_edit(path, bound):
    rendered = json.loads(raw(path))
    if rendered != bound:
        refuse("The saved renderer EDL differs from the exact input sent to media.render")
    return rendered


def durable_actual_edit(planned, rendered, optional_sound, absent_sound):
    """Describe the edit actually rendered without retaining temporary Files roads."""
    absent = set(absent_sound)
    if len(absent) != len(absent_sound) or not absent.issubset(set(optional_sound)):
        refuse("Actual edit omits a sound outside the declared optional graphics outputs")
    expected, actual = copy.deepcopy(planned), copy.deepcopy(rendered)
    rows = expected["audio_graph"]["narration"]
    removed = [{"index": i, "placement": row} for i, row in enumerate(rows) if row["artifact"] in absent]
    if {r["placement"]["artifact"] for r in removed} != absent:
        refuse("An omitted optional sound is not a placement in the captured edit")
    expected["audio_graph"]["narration"] = [row for row in rows if row["artifact"] not in absent]
    bindings = []
    for i, clip in enumerate(actual["spine"]["segments"]):
        identity, suffix = file_source(clip["source"])
        clip["source"] = identity + suffix
        bindings.append({"path": ["spine", "segments", i, "source"], "identity": identity, "suffix": suffix})
    for i, row in enumerate(actual["audio_graph"]["narration"]):
        if not row["artifact"].startswith("/"):
            identity, suffix = file_source(row["artifact"])
            row["artifact"] = identity + suffix
            bindings.append({"path": ["audio_graph", "narration", i, "artifact"], "identity": identity, "suffix": suffix})
    if actual != expected:
        refuse("The actual renderer edit changed more than Files roads or its explicitly absent optional sound")
    return actual, {"protocol": "durable-actual-cut-edit/1", "stream_bindings": bindings,
                    "removed_optional_sound": removed, "all_other_fields_preserved": True}


def checkpoint_layout_check(bound, req, plan, rules, manifest, spec, renderer, geometry, work):
    """Use the existing person reader and dry checker on the corrected actual picture geometry."""
    from concurrent.futures import ThreadPoolExecutor
    import cut
    import framing
    import layout_dry_check
    timeline = json.loads(raw(work / "timeline.json"))
    frames, pauses, pictures = {}, {}, []
    for clip in bound["spine"]["segments"]:
        match = re.fullmatch(r"(\d{2})([a-z]?)", str(clip["id"]))
        if not match:
            refuse("The compiled picture cannot map to its original timeline segment")
        seg = int(match[1])
        if clip.get("still"):
            pauses[seg] = pauses.get(seg, 0) + clip["frames"]
        else:
            frames[seg] = frames.get(seg, 0) + clip["frames"]
            pictures.append((seg, clip))
    lay = {"timeline": timeline, "frames": frames, "pause": pauses, "seconds": manifest["seconds"]}
    people = {}
    by_id = {row["id"]: row for row in geometry["clips"]}
    if req.get("person_reader"):
        def measure(item):
            seg, clip = item
            size = by_id[clip["id"]]
            chain = framing.analysis_chain(clip, (size["source_width"], size["source_height"]), rules, clip.get("grade"))
            boxes = cut.people_over(req, clip["source"], chain, clip.get("in", 0),
                                    clip["frames"] / manifest["fps"], work, "checkpoint-" + clip["id"],
                                    short_window=clip["frames"] / manifest["fps"] < 0.5)
            return seg, boxes
        with ThreadPoolExecutor(max_workers=6) as pool:
            for seg, found in pool.map(measure, pictures):
                row = people.setdefault(seg, {"heads": [], "legs": []})
                for name in row:
                    row[name].extend(found.get(name, []))
    events = [{k: v for k, v in e.items() if k != "follows_speech"} for e in spec.get("events", [])]
    captions = [{k: v for k, v in e.items() if k != "follows_speech"} for e in spec.get("events", []) if e.get("follows_speech")]
    result = layout_dry_check.check(req, renderer, rules, lay, events, work, moment="compiled-checkpoint",
        seconds=manifest["seconds"], heads={i: p["heads"] for i, p in people.items()},
        legs={i: p["legs"] for i, p in people.items()}, captions=captions, devices=req["devices"])
    return {**result, "person_reader_used": bool(req.get("person_reader")), "people": people,
            "meaning": "Fresh corrected-picture geometry and the original person/layout checks, with the preserved graphic times and positions."}


def keep_checkpoint(job, out, receipt=None):
    """Resume an interrupted keep from a producer-written, pinned render receipt; never render again."""
    verify_job(job)
    if receipt is None:
        receipt = json.loads(pinned(job["checkpoint"].get("render_receipt") or {}))
    if receipt.get("protocol") != "compiled-cut-render/1" or receipt["run"] != job["run"] or receipt["slug"] != job["slug"]:
        refuse("The kept render receipt belongs to another original run")
    if receipt.get("checkpoint") != job["checkpoint"]["manifest"]:
        refuse("The render was made from another compiled checkpoint")
    req = json_pin(job["request"])
    work = Path(req["folders"]["work"]) / job["slug"]
    final = Path(req["folders"]["seen"]) / req.get("cut_file", job["slug"] + ".mp4")
    unfinished = work / final.name
    if receipt.get("unfinished") != str(unfinished) or receipt.get("final") != str(final) or final.exists():
        refuse("The render's final destination changed or already exists")
    if receipt.get("wholeness", {}).get("whole") is not True or any(not c.get("passed") for c in receipt.get("checks", [])):
        refuse("The existing render did not pass its original local completion checks")
    for pin in receipt["files"]:
        if evidence(pin["path"]) != pin:
            refuse("A rendered artifact changed before keep-only continuation")
    sys.path.insert(0, str(Path(job["runtime"]["workshop"]) / "tools/assemble-a-plan-into-a-cut/do-work"))
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import assemble
    import media
    import scratch
    import storyboard
    req, _ = assemble.read_request(["--request", job["request"]["path"]])
    out = Path(out)
    if not out.exists():
        out.mkdir(parents=True, exist_ok=False)
    receipt_path = Path(receipt["receipt_file"])
    if json.loads(raw(receipt_path)) != receipt:
        refuse("The producer's immutable render receipt changed")
    items = [(p["path"], "deliverable" if p["path"] == str(unfinished) else "intermediate") for p in receipt["files"]]
    # The receipt cannot hash itself; keep its now-finished bytes as a separate declared item.
    items.append((str(receipt_path), "intermediate"))
    kept = storyboard.keep_files(req, job["slug"], items, out, scratch)
    final.parent.mkdir(parents=True, exist_ok=True)
    unfinished.rename(final)
    result = {**receipt["result"], "cut": str(final), "kept": kept, "rerendered": False,
              "seconds_made": media.probe_dur(final), "render_receipt": receipt["receipt_file"]}
    write_new(out / "rendered-checkpoint.json", encoded(result))
    return result


def finish_render(job, out, receipt, *, render_only=False):
    """Write the existing durable render boundary before any optional keeping."""
    write_new(Path(receipt["receipt_file"]), encoded(receipt))
    if not render_only:
        return keep_checkpoint(job, out, receipt)
    return {**receipt["result"], "rendered": True, "kept": False, "approved": False,
            "unfinished": receipt["unfinished"], "render_receipt": receipt["receipt_file"],
            "next_phase": "keep-checkpoint"}


def render_checkpoint(job, out, *, render_only=False):
    manifest = verify_job(job)
    sys.path.insert(0, str(Path(job["runtime"]["workshop"]) / "tools/assemble-a-plan-into-a-cut/do-work"))
    import assemble
    import clip_geometry
    import cut
    import graphics
    import media
    import scratch
    import streams
    req, _ = assemble.read_request(["--request", job["request"]["path"]])
    scratch.require_keep(req)
    plan = cut.Plan(req, Path(job["plan"]["path"]))
    rules = cut.rules_of(req, cut.frame_of(plan)[0][1:])
    work, seen = cut.folders_of(req, plan)
    final = seen / req.get("cut_file", job["slug"] + ".mp4")
    unfinished = work / final.name
    if final.exists() or unfinished.exists():
        refuse("A rendered cut already exists; inspect and keep it rather than rendering again")
    # A separate reviewed storyboard must be actually kept and match this exact layout.
    receipt = job["checkpoint"].get("storyboard")
    if not receipt:
        refuse("A full checkpoint render needs its exact kept storyboard receipt")
    kept = json.loads(pinned(receipt))
    if (kept.get("before_full_render") is not True or not kept.get("kept") or kept.get("slug") != job["slug"]
            or not all(IDENTITY.fullmatch(row.get("identity", "")) for row in kept["kept"])):
        refuse("The storyboard was not verified in Files")
    for name, path in {"edit": work / "edit.json", "timeline": work / "timeline.json", "spec": Path(req["folders"]["specs"]) / (job["slug"] + ".json")}.items():
        if evidence(path) != kept["original_layout"][name]:
            refuse("The kept storyboard does not cover the compiled layout being rendered")
    out = Path(out)
    out.mkdir(parents=True, exist_ok=False)
    write_new(out / "execution-job.json", encoded(job))
    edit = json.loads(raw(work / "edit.json"))
    spec = json.loads(raw(Path(req["folders"]["specs"]) / (job["slug"] + ".json")))
    renderer = graphics.Renderer(req["overlay_renderer"], rules)
    style = req.get("style") or req["devices"]["voiced_line"]["default_style"]
    ident = renderer.ident("cut", style)
    drawn = {**spec, "id": ident, "still_bg": "none", "events": [{k: v for k, v in e.items() if k != "follows_speech"} for e in spec.get("events", [])]}
    bound = bind_streams(edit, req, streams)
    geometry = clip_geometry.geometry(bound, rules["frame"])
    geometry["framing"] = json.loads(raw(work / "framing.json"))
    layout = checkpoint_layout_check(bound, req, plan, rules, manifest, spec, renderer, geometry, work)
    write_new(out / "layout-check.json", encoded(layout))
    write_new(out / "geometry.json", encoded(geometry))
    od = renderer.render(work / "gfx", drawn, ident)
    for path in manifest["generated_overlay"]:
        if not Path(path).is_file():
            refuse("The original graphics renderer did not produce the declared overlay")
    absent_sound = [path for path in manifest["optional_generated_sound"] if not Path(path).is_file()]
    bound["audio_graph"]["narration"] = [r for r in bound["audio_graph"]["narration"] if r.get("artifact") not in absent_sound]
    write_new(out / "render-edit.json", encoded(bound))
    media.render(bound, unfinished, work / "rendered-edit")
    whole = media.end_sound_with_picture(unfinished, manifest["seconds"], rules)
    if not whole["whole"]:
        refuse(f"The compiled cut is not whole: {whole['why']}")
    values = {"cut": str(unfinished), "spec": str(Path(req["folders"]["specs"]) / (job["slug"] + ".json")),
              "overlay": manifest["generated_overlay"][0], "timeline": str(od / renderer.row["outputs"]["timeline"]),
              "work": str(work), "plan_file": str(plan.file), "plan": plan.plan, "plan_text": json.dumps(plan.plan),
              "cut_timeline": str(work / "timeline.json")}
    checks = cut.run_checks(req.get("checks", []), values, work)
    if any(not check["passed"] for check in checks):
        refuse("An original local render check failed; inspect its saved result")
    verify_job(job)
    # Preserve the exact played-audio graph after rendering, without changing the renderer input or the captured plan.
    actual, actual_proof = durable_actual_edit(edit, saved_renderer_edit(out / "render-edit.json", bound),
                                               manifest["optional_generated_sound"], absent_sound)
    actual_path = work / "edit.json"
    if actual_proof["removed_optional_sound"]:
        actual_path = out / "actual-edit.json"
        write_new(actual_path, encoded(actual))
    actual_proof.update({"planned_edit": evidence(work / "edit.json"), "render_edit": evidence(out / "render-edit.json"),
                         "actual_edit": evidence(actual_path)})
    write_new(out / "actual-edit-evidence.json", encoded(actual_proof))
    # The keeper receives a bounded, declared set of captured inputs and produced artifacts.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import storyboard
    items = [(p["path"], "intermediate") for p in checkpoint_inputs(job)]
    items += [(str(out / "execution-job.json"), "intermediate"), (str(out / "render-edit.json"), "intermediate"),
              (str(out / "geometry.json"), "intermediate"), (str(out / "actual-edit-evidence.json"), "intermediate")]
    if actual_path != work / "edit.json":
        items.append((str(actual_path), "intermediate"))
    items += [(str(p), "intermediate") for p in sorted(work.rglob("*")) if p.is_file() and p.suffix.lower() in scratch.VIDEO and p != unfinished]
    items += [(str(unfinished), "deliverable")]
    items += [(str(out / "layout-check.json"), "intermediate")]
    result = {"slug": job["slug"], "seconds": manifest["seconds"],
              "edit": str(work / "edit.json"), "render_edit": str(out / "render-edit.json"), "geometry": str(out / "geometry.json"),
              "actual_edit": str(actual_path), "actual_edit_evidence": str(out / "actual-edit-evidence.json"),
              "timeline": str(work / "timeline.json"), "words": str(work / "words.json"), "spec": values["spec"],
              "framing": str(work / "framing.json"), "wholeness": whole, "checks": checks, "layout_check": [layout],
              "files_bytes": streams.read_so_far(), "absent_optional_graphics_sound": absent_sound,
              "compiled_checkpoint": job["checkpoint"]["manifest"], "requires_original_downstream_checks": True}
    if job.get("runtime_revision"):
        result["runtime_revision"] = job["runtime_revision"]
    receipt_path = out / "render-receipt.json"
    receipt = {"protocol": "compiled-cut-render/1", "run": job["run"], "slug": job["slug"],
               "checkpoint": job["checkpoint"]["manifest"], "unfinished": str(unfinished), "final": str(final),
               "wholeness": whole, "checks": checks, "result": result, "receipt_file": str(receipt_path),
               "files": [evidence(path) for path in sorted({str(path) for path, _ in items})]}
    return finish_render(job, out, receipt, render_only=render_only)


if __name__ == "__main__":
    try:
        args = sys.argv[1:]
        keep_only = len(args) == 5 and args[-1] == "--keep-only"
        render_only = len(args) == 5 and args[-1] == "--render-only"
        if ((len(args) != 4 and not (keep_only or render_only)) or args[0] not in ("--settings", "--job")
                or args[2] != "--out" or ((keep_only or render_only) and args[0] != "--job")):
            refuse("Usage: compiled_checkpoint.py --settings SETTINGS|--job JOB --out NEW_OUTPUT [--render-only|--keep-only for --job]")
        value = json.loads(raw(args[1]))
        result = (prepare_checkpoint(value, args[3]) if args[0] == "--settings" else
                  keep_checkpoint(value, args[3]) if keep_only else render_checkpoint(value, args[3], render_only=render_only))
        print(json.dumps({"result": result}))
    except Exception as error:
        print(json.dumps({"error": str(error)}))
        sys.exit(1)
