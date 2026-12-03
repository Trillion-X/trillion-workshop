"""Critic findings that gate delivery: every Blocker and Should-fix is fixed or waived before a job finishes.

Once a critic has answered (any FINDINGS.md in <job>/review/, quality or lean mode, a self-review included),
`showtime job note <job> --stage deliver` refuses to record the delivery while a Blocker or Should-fix is
open, and `qa`, `status`, `deliver exports` and the receipt name what is open. A job no critic answered keeps
its old behaviour (quality mode says "review pending"; lean says nothing). Polish never gates.

Each finding has an id from its place in the file, so the maker and a later critic can name it:
  r1-B2     round 1's FINDINGS.md, the second bullet under BLOCKERS (S: SHOULD-FIX, P: POLISH)
  r2o1-S1   round 2 is pairwise: order-1/FINDINGS.md, the first SHOULD-FIX bullet
Which findings count: every Blocker and Should-fix bullet of a single round ("none" is no finding); in a
pairwise round only those tagged with the version that came out best (review-verdict's winner; before the
verdict, the new version). A finding about the version that lost is not about the video that ships.
Polish bullets have ids too (r1-P1), so `review-respond --fixed r1-P1` records them, but they are never "open".

Statements, one per line (a bullet, backticks or bold around them are fine):
  fixed r1-S2: what changed            the maker (review/round-N/RESPONSE.md) or a later critic (PREVIOUS)
  not fixed r1-S2: what is still wrong a later critic, or the maker: opens it again
  waived r1-S2: why it ships as is     the maker only (RESPONSE.md); `won't fix r1-S2: ...` is the same
Several ids may share one statement (`fixed r1-S1, r1-S2: ...`). A waiver needs its reason; a critic cannot
waive. Statements are read oldest round first, the critic's FINDINGS.md before the maker's RESPONSE.md in each
round, and the last one about an id wins. `showtime review-respond` writes the maker's lines into the latest
answered round's RESPONSE.md (an unanswered round is rebuilt by review-pack, so nothing is written there).

A critic that cannot write files returns its answer as text; `showtime review-findings` cuts the reply to the
answer (extract), checks it against CRITIC.md's format (shape) and saves it as the round's FINDINGS.md.

Read-only and stdlib only, like st.job.review_state.
"""
from __future__ import annotations

import json
import os
import re
import stat
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

KEYS = ".pairwise-keys"            # st.qa.pairwise.KEYS
RESPONSE = "RESPONSE.md"
SEVERITY = {"B": "blocker", "S": "should-fix", "P": "polish"}
_MAX_FILE = 1024 * 1024
_MAX_TOTAL = 8 * 1024 * 1024
_MAX_ROUNDS = 128
_MAX_NAMESPACE_ENTRIES = 512


class FindingsUnavailable(RuntimeError):
    """The strict findings read could not establish complete, safe review coverage."""

    def __init__(self, reason: str):
        self.reason = reason
        super().__init__("findings unavailable: " + reason)

# a section heading: "BLOCKERS:", "**SHOULD-FIX:**", "## Polish", "FIRST VIEWER (one line per part):"
_HEAD = re.compile(r"^\W*(BLOCKERS?|SHOULD[- ]?FIX(?:ES)?|POLISH|WHAT WORKS|DECLINED TO JUDGE|BEST POSTER FRAME|"
                   r"VERDICT|PREFERENCE|WOULD I POST|PREVIOUS|FIRST[- ]VIEWER|HEARING)\b", re.I)
_BULLET = re.compile(r"^(?:[-*+•]|\d+[.)])\s+(.*)$")
_EMPTY = re.compile(r"^\W*(none|n/?a|nothing|no\s+(blockers?|should[- ]?fix(es)?|findings?|issues?))\b\W*$|^\W*$|^\.\.\.$",
                    re.I)
_STRICT_EMPTY_NEUTRAL = re.compile(r"^\s*(?:none|n/?a|nothing|no\s+(?:findings?|issues?))[.!]?\s*$", re.I)
_STRICT_EMPTY_BY_CATEGORY = {
    "B": re.compile(r"^\s*no\s+blockers?[.!]?\s*$", re.I),
    "S": re.compile(r"^\s*no\s+should[- ]?fix(?:es)?[.!]?\s*$", re.I),
    "P": re.compile(r"^\s*no\s+polish[.!]?\s*$", re.I),
}
_LABEL = re.compile(r"\[\s*([XY])\s*\]")
_SIDE_FRAME = re.compile(r"(?:^|[\s(`/\\])\.\./([XY])[/\\]|(?:^|[\s(`])([XY])[/\\]frames[/\\]")
ID = r"r\d+(?:o[12])?-[BSP]\d+"
_ID = re.compile(ID, re.I)
_STATEMENT = re.compile(r"^(not\s+fixed|fixed|waived?|won['\u2019]?t\s+fix|will\s+not\s+fix)\s*[:(\[]?\s*"
                        r"(%s(?:\s*[\])]?\s*(?:,|&|\band\b)\s*[\[(]?\s*%s)*)\s*[\])*_]*\s*(?:[:\-–—]+\s*(.*))?$"
                        % (ID, ID), re.I)


def _read(p: Path, *, strict: bool = False) -> Any:
    try:
        return json.loads(_text(p, strict=strict))
    except FindingsUnavailable:
        raise
    except (OSError, ValueError, UnicodeError):
        if strict:
            raise FindingsUnavailable("malformed JSON review input")
        return None


def _text(f: Path, *, strict: bool = False) -> str:
    try:
        if not strict:
            return f.read_text(encoding="utf-8", errors="replace")[:60000] if f.is_file() else ""
        return _strict_text_from_disk(f)
    except FindingsUnavailable:
        raise
    except (OSError, UnicodeError):
        if strict:
            raise FindingsUnavailable("review input is unreadable or malformed UTF-8")
        return ""


def _strict_text_from_disk(f: Path) -> str:
    try:
        st = f.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_size > _MAX_FILE:
            raise FindingsUnavailable("review input is unsafe or oversized")
        nofollow = getattr(os, "O_NOFOLLOW", None)
        nonblock = getattr(os, "O_NONBLOCK", None)
        if nofollow is None or nonblock is None:
            raise FindingsUnavailable("safe review input flags are unavailable")
        flags = os.O_RDONLY | nofollow | nonblock
        fd = os.open(str(f), flags)
        try:
            opened = os.fstat(fd)
            identity = lambda x: (x.st_dev, x.st_ino, x.st_mode, x.st_size, x.st_mtime_ns, x.st_ctime_ns)
            if not stat.S_ISREG(opened.st_mode) or identity(opened) != identity(st):
                raise FindingsUnavailable("review input changed while opening")
            with os.fdopen(fd, "rb") as stream:
                fd = -1
                data = stream.read(_MAX_FILE + 1)
                after_open = os.fstat(stream.fileno())
            after_path = f.lstat()
        finally:
            if fd >= 0:
                os.close(fd)
        if identity(after_open) != identity(st) or identity(after_path) != identity(st):
            raise FindingsUnavailable("review input changed while reading")
        if len(data) > _MAX_FILE:
            raise FindingsUnavailable("review input is oversized")
        if len(data) != st.st_size:
            raise FindingsUnavailable("review input changed while reading")
        return data.decode("utf-8", errors="strict")
    except FindingsUnavailable:
        raise
    except (OSError, UnicodeError):
        raise FindingsUnavailable("review input is unreadable or malformed UTF-8")


def _strict_text(path: Path, capsule: Dict[str, bytes]) -> str:
    try:
        return capsule[str(path)].decode("utf-8", errors="strict")
    except KeyError:
        raise FindingsUnavailable("review input was not present in the read snapshot")
    except UnicodeError:
        raise FindingsUnavailable("review input is malformed UTF-8")


def _strict_read(path: Path, capsule: Dict[str, bytes]) -> Any:
    try:
        return json.loads(_strict_text(path, capsule))
    except FindingsUnavailable:
        raise
    except (ValueError, TypeError):
        raise FindingsUnavailable("malformed JSON review input")


def _strict_optional_read(path: Path, capsule: Dict[str, bytes]) -> Any:
    if str(path) in capsule:
        return _strict_read(path, capsule)
    return None


def _strict_empty(body: str, category: str) -> bool:
    """Accept category-neutral empty markers or an empty marker naming this category."""
    return bool(_STRICT_EMPTY_NEUTRAL.fullmatch(body) or _STRICT_EMPTY_BY_CATEGORY[category].fullmatch(body))


def norm_id(s: str) -> str:
    """'R1-s2' -> 'r1-S2' (ids are matched without regard to case)."""
    m = re.fullmatch(r"\s*r(\d+)(?:o([12]))?-([BSP])(\d+)\s*", s, re.I)
    if not m:
        return s.strip()
    return "r%s%s-%s%s" % (m.group(1), "o" + m.group(2) if m.group(2) else "", m.group(3).upper(), m.group(4))


# ------------------------------------------------------------------ parsing one FINDINGS.md

def parse(text: str, prefix: str) -> List[Dict[str, Any]]:
    """The Blocker, Should-fix and Polish bullets of one FINDINGS.md, in order: [{id, severity, text, video}].
    prefix is "r1" (a single round) or "r2o1" (order 1 of pairwise round 2); video is the [X]/[Y] tag of a
    pairwise finding (None when it names neither)."""
    out: List[Dict[str, Any]] = []
    sev: Optional[str] = None
    count = {"B": 0, "S": 0, "P": 0}
    for raw in text.splitlines():
        line = raw.strip().strip("`").strip()
        b = _BULLET.match(line)
        if b:
            body = b.group(1)
        else:
            h = _HEAD.match(line)
            if h:
                word = h.group(1).upper()
                sev = "B" if word.startswith("BLOCKER") else "S" if word.startswith("SHOULD") else "P" if word == "POLISH" else None
            # a finding on the heading's own line ("BLOCKERS: t=0.00s frames/... black"), not a "(...)" note
            body = line[h.end():].lstrip(" :*_") if h and sev else ""
            if not body or body.startswith("("):
                continue
        if sev is None:
            continue
        body = body.strip().strip("`").strip()
        if _EMPTY.match(body):
            continue
        count[sev] += 1
        lab = _LABEL.search(body)
        side = None if lab else _SIDE_FRAME.search(body)
        video = lab.group(1).upper() if lab else ((side.group(1) or side.group(2)).upper() if side else None)
        out.append({"id": "%s-%s%d" % (prefix, sev, count[sev]), "severity": SEVERITY[sev], "text": " ".join(body.split()),
                    "video": video})
    return out


def _exists_any(path: Path) -> bool:
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False
    except OSError:
        raise FindingsUnavailable("review input cannot be inspected")


def _exists_regular(path: Path) -> bool:
    try:
        st = path.lstat()
    except FileNotFoundError:
        return False
    except OSError:
        raise FindingsUnavailable("review input cannot be inspected")
    if not stat.S_ISREG(st.st_mode):
        raise FindingsUnavailable("review input is not a regular file")
    return True


def _check_dir(path: Path, *, optional: bool) -> bool:
    try:
        st = path.lstat()
    except FileNotFoundError:
        if optional:
            return False
        raise FindingsUnavailable("review directory is missing")
    except OSError:
        raise FindingsUnavailable("review directory cannot be inspected")
    if not stat.S_ISDIR(st.st_mode):
        raise FindingsUnavailable("review directory is unsafe")
    return True


def _validate_pairwise_key(key: Dict[str, Any]) -> None:
    labels = []
    for side in ("new", "old"):
        item = key.get(side)
        label = item.get("label") if isinstance(item, dict) else None
        if label not in ("X", "Y"):
            raise FindingsUnavailable("pairwise key has an unknown version label")
        labels.append(label)
    if len(set(labels)) != 2:
        raise FindingsUnavailable("pairwise key labels are not unique")


def _strict_snapshot(review: Path) -> Tuple[Tuple[Tuple[str, int, int, int, int, int, int, bytes], ...], Dict[str, bytes]]:
    """Bound and fingerprint the recognized review tree before/after a strict read."""
    _check_dir(review, optional=True)
    if not review.exists():
        return (), {}
    started = time.monotonic()
    entries = []
    capsule: Dict[str, bytes] = {}
    total = 0
    namespace_count = 0

    def scan(directory: Path, limit: int = _MAX_NAMESPACE_ENTRIES) -> List[Path]:
        nonlocal namespace_count
        result = []
        try:
            with os.scandir(directory) as iterator:
                for item in iterator:
                    namespace_count += 1
                    if namespace_count > _MAX_NAMESPACE_ENTRIES or len(result) >= limit:
                        raise FindingsUnavailable("review namespace is too large")
                    result.append(Path(item.path))
        except FindingsUnavailable:
            raise
        except OSError:
            raise FindingsUnavailable("review namespace cannot be scanned")
        return result

    def remember(path: Path, body: Optional[bytes] = None) -> os.stat_result:
        try:
            st = path.lstat()
        except OSError:
            raise FindingsUnavailable("review namespace changed during scan")
        entries.append((str(path), st.st_dev, st.st_ino, st.st_mode, st.st_size,
                        st.st_mtime_ns, st.st_ctime_ns, body or b""))
        if body is not None:
            capsule[str(path)] = body
        return st

    remember(review)
    for child in scan(review):
        if time.monotonic() - started > 5:
            raise FindingsUnavailable("review namespace scan timed out")
        child_st = remember(child)
        if child.name == KEYS:
            if not stat.S_ISDIR(child_st.st_mode):
                raise FindingsUnavailable("pairwise key directory is unsafe")
            for p in scan(child, _MAX_ROUNDS):
                if not re.fullmatch(r"round-\d+\.json", p.name):
                    remember(p)
                    raise FindingsUnavailable("unknown pairwise key input")
                if time.monotonic() - started > 5:
                    raise FindingsUnavailable("review namespace scan timed out")
                if not _exists_regular(p):
                    raise FindingsUnavailable("pairwise key is unsafe")
                st = p.lstat()
                if st.st_size > _MAX_TOTAL - total:
                    raise FindingsUnavailable("review inputs exceed the size limit")
                total += st.st_size
                body = _strict_text_from_disk(p).encode("utf-8")
                remember(p, body)
        elif re.fullmatch(r"round-\d+", child.name):
            if not stat.S_ISDIR(child_st.st_mode):
                raise FindingsUnavailable("review round is unsafe")
            for p in scan(child):
                if time.monotonic() - started > 5:
                    raise FindingsUnavailable("review namespace scan timed out")
                p_st = remember(p)
                recognized = p.name in ("FINDINGS.md", RESPONSE, "verdict.json") or re.fullmatch(r"order-[12]", p.name)
                if not recognized:
                    continue
                if p.name.startswith("order-"):
                    if not stat.S_ISDIR(p_st.st_mode):
                        raise FindingsUnavailable("pairwise order directory is unsafe")
                    for q in scan(p, 32):
                        if time.monotonic() - started > 5:
                            raise FindingsUnavailable("review namespace scan timed out")
                        q_st = remember(q)
                        if q.name != "FINDINGS.md":
                            continue
                        if not _exists_regular(q):
                            raise FindingsUnavailable("findings file is unsafe")
                        st = q.lstat()
                        if st.st_size > _MAX_TOTAL - total:
                            raise FindingsUnavailable("review inputs exceed the size limit")
                        total += st.st_size
                        body = _strict_text_from_disk(q).encode("utf-8")
                        # Replace the metadata-only record with a body fingerprint.
                        entries[-1] = (str(q), st.st_dev, st.st_ino, st.st_mode, st.st_size,
                                       st.st_mtime_ns, st.st_ctime_ns, body)
                        capsule[str(q)] = body
                else:
                    if time.monotonic() - started > 5:
                        raise FindingsUnavailable("review namespace scan timed out")
                    if not _exists_regular(p):
                        raise FindingsUnavailable("review input is unsafe")
                    st = p.lstat()
                    if st.st_size > _MAX_TOTAL - total:
                        raise FindingsUnavailable("review inputs exceed the size limit")
                    total += st.st_size
                    body = _strict_text_from_disk(p).encode("utf-8")
                    entries[-1] = (str(p), st.st_dev, st.st_ino, st.st_mode, st.st_size,
                                   st.st_mtime_ns, st.st_ctime_ns, body)
                    capsule[str(p)] = body
    return tuple(sorted(entries)), capsule


def statements(text: str, who: str) -> List[Dict[str, Any]]:
    """fixed / not fixed / waived lines of one file: [{ids, status, note, by}]. who: 'critic' or 'maker';
    a critic's waiver does not count, and a waiver without a reason is no waiver."""
    out: List[Dict[str, Any]] = []
    for raw in text.splitlines():
        line = raw.strip()
        b = _BULLET.match(line)
        line = (b.group(1) if b else line).strip().strip("`*_").strip()
        m = _STATEMENT.match(line)
        if not m:
            continue
        verb = m.group(1).lower()
        note = re.sub(r"\s*\(finding:.*$", "", " ".join((m.group(3) or "").split())).strip("`*_ ").lstrip("> ")
        status = "open" if verb.startswith("not") else "fixed" if verb == "fixed" else "waived"
        if status == "waived" and (who != "maker" or not note):
            continue
        out.append({"ids": [norm_id(i) for i in _ID.findall(m.group(2))], "status": status, "note": note, "by": who})
    return out


# ------------------------------------------------------------------ the job

def _round_dirs(job: Path, *, strict: bool = False,
                snapshot: Sequence[Tuple[str, int, int, int, int, int, int, bytes]] = ()) -> List[Tuple[int, Path]]:
    root = job / "review"
    out = []
    if strict:
        _check_dir(root, optional=True)
    if strict:
        prefix = str(root) + os.sep
        for entry in snapshot:
            path = entry[0]
            if os.path.dirname(path) != str(root):
                continue
            match = re.fullmatch(r"round-(\d+)", os.path.basename(path))
            if match and stat.S_ISDIR(entry[3]):
                out.append((int(match.group(1)), Path(path)))
    elif root.is_dir():
        for d in root.glob("round-*"):
            m = re.fullmatch(r"round-(\d+)", d.name)
            if m and d.is_dir():
                out.append((int(m.group(1)), d))
    if strict and len(out) > _MAX_ROUNDS:
        raise FindingsUnavailable("too many review rounds")
    return sorted(out)


def _answered(f: Path, *, strict: bool = False) -> bool:
    if strict:
        if not _exists_regular(f):
            return False
        if f.stat().st_size == 0:
            raise FindingsUnavailable("present findings document is empty")
        return True
    return f.is_file() and f.stat().st_size > 0


def _best_label(root: Path, n: int, d: Path, *, strict: bool = False,
                capsule: Optional[Dict[str, bytes]] = None) -> Optional[str]:
    """The label ([X]/[Y]) of the version that came out best in pairwise round n (before review-verdict: the
    new one); None when the round is not pairwise."""
    key_path = root / KEYS / ("round-%d.json" % n)
    key = _strict_optional_read(key_path, capsule or {}) if strict else _read(key_path)
    if not isinstance(key, dict):
        if strict and _exists_any(key_path):
            raise FindingsUnavailable("pairwise key is malformed")
        return None
    if strict:
        _validate_pairwise_key(key)
    verdict_path = d / "verdict.json"
    v = _strict_optional_read(verdict_path, capsule or {}) if strict else _read(verdict_path)
    winner = "new"
    if strict and isinstance(v, dict) and "winner" in v and v["winner"] not in ("new", "old"):
        raise FindingsUnavailable("pairwise verdict has an unknown winner")
    if strict and isinstance(v, dict) and "improved" in v and not isinstance(v["improved"], bool):
        raise FindingsUnavailable("pairwise verdict has an invalid improved value")
    if isinstance(v, dict) and v.get("winner") in ("new", "old"):
        winner = v["winner"]
    elif isinstance(v, dict) and "improved" in v:
        winner = "new" if v.get("improved") else "old"
    elif strict and str(verdict_path) in (capsule or {}):
        raise FindingsUnavailable("pairwise verdict is malformed or unknown")
    if strict and isinstance(v, dict) and "winner" in v and "improved" in v:
        if not isinstance(v["improved"], bool) or ("new" if v["improved"] else "old") != winner:
            raise FindingsUnavailable("pairwise verdict fields disagree")
    lab = (key.get(winner) or {}).get("label") if isinstance(key.get(winner), dict) else None
    return str(lab).upper() if lab else "?"


def collect(job: Path, *, strict: bool = False) -> Dict[str, Any]:
    """Every finding of the job with its state (polish included; only blockers and should-fix can be open):
    {applies, findings: [{id, round, severity, text, file, status, by, note}], open, fixed, waived, unknown}.
    applies: a critic answered at least once (otherwise nothing here gates)."""
    review = job / "review"
    if strict:
        before, capsule = _strict_snapshot(review)
    else:
        before, capsule = (), {}
    rounds = _round_dirs(job, strict=strict, snapshot=before)
    found: List[Dict[str, Any]] = []
    stmts: List[Dict[str, Any]] = []
    applies = False
    for n, d in rounds:
        key_path = review / KEYS / ("round-%d.json" % n)
        pairwise_declared = str(key_path) in capsule if strict else False
        order_dirs = [d / ("order-%d" % k) for k in (1, 2)]
        snapshot_paths = {item[0] for item in before} if strict else set()
        if strict and not pairwise_declared and any(str(p) in snapshot_paths for p in order_dirs):
            raise FindingsUnavailable("pairwise findings have no declared version key")
        best = _best_label(review, n, d, strict=strict, capsule=capsule)
        files = [(d / "FINDINGS.md", "r%d" % n)] if best is None else \
            [(d / ("order-%d" % k) / "FINDINGS.md", "r%do%d" % (n, k)) for k in (1, 2)]
        for f, prefix in files:
            if strict and best is not None:
                partner = d / ("order-%d" % (2 if prefix.endswith("o1") else 1)) / "FINDINGS.md"
                this_answered = str(f) in capsule
                other_answered = str(partner) in capsule
                if this_answered and not capsule[str(f)].strip():
                    raise FindingsUnavailable("present findings document is empty")
                if other_answered and not capsule[str(partner)].strip():
                    raise FindingsUnavailable("present findings document is empty")
                if this_answered != other_answered:
                    raise FindingsUnavailable("pairwise findings are incomplete")
            answered = str(f) in capsule if strict else _answered(f)
            if strict and answered and not capsule[str(f)].strip():
                raise FindingsUnavailable("present findings document is empty")
            if not answered:
                continue
            applies = True
            text = _strict_text(f, capsule) if strict else _text(f)
            if strict:
                categories = set()
                covered = set()
                category = None
                for raw in text.splitlines():
                    h = _HEAD.match(raw.strip().strip("`"))
                    if h:
                        word = h.group(1).upper()
                        category = "B" if word.startswith("BLOCKER") else "S" if word.startswith("SHOULD") else "P" if word == "POLISH" else None
                        if category:
                            categories.add(category)
                            tail = raw.strip().strip("`")[h.end():].strip(" :*_\t")
                            if tail and _strict_empty(tail, category):
                                covered.add(category)
                        continue
                    if category:
                        line = raw.strip()
                        bullet = _BULLET.match(line)
                        body = bullet.group(1) if bullet else line
                        if _strict_empty(body, category):
                            covered.add(category)
                parsed = parse(text, prefix)
                covered.update({"B" if f["severity"] == "blocker" else "S" if f["severity"] == "should-fix" else "P" for f in parsed})
                if categories != {"B", "S", "P"} or covered != {"B", "S", "P"}:
                    raise FindingsUnavailable("findings document lacks complete severity coverage")
            for it in parse(text, prefix):
                if strict and best is not None and it["video"] not in ("X", "Y"):
                    raise FindingsUnavailable("pairwise finding has no attributable version")
                if best is not None and it["video"] != best:
                    continue            # about the version that lost, or names no version: not the video that ships
                found.append({"id": it["id"], "round": n, "severity": it["severity"], "text": it["text"],
                              "file": str(f), "status": "open", "by": None, "note": ""})
            stmts += statements(text, "critic")
        response = d / RESPONSE
        if strict:
            if str(response) in capsule:
                stmts += statements(_strict_text(response, capsule), "maker")
        else:
            stmts += statements(_text(response), "maker")
    by_id = {f["id"]: f for f in found}
    unknown: List[str] = []
    for s in stmts:
        for i in s["ids"]:
            f = by_id.get(i)
            if f is None:
                unknown.append(i)
                continue
            f.update(status=s["status"], by=s["by"], note=s["note"])
    sev = {"blocker": 0, "should-fix": 1, "polish": 2}
    found.sort(key=lambda f: (f["status"] != "open", sev[f["severity"]], f["round"], f["id"]))
    if strict and _strict_snapshot(review)[0] != before:
        raise FindingsUnavailable("review inputs changed during collection")
    return {"applies": applies, "findings": found,
            "open": [f for f in found if f["status"] == "open" and f["severity"] != "polish"],   # polish never gates
            "fixed": [f for f in found if f["status"] == "fixed"],
            "waived": [f for f in found if f["status"] == "waived"],
            "unknown": sorted(set(unknown))}


def latest_answered_round(job: Path) -> Optional[Path]:
    """The newest round folder a critic answered: where the maker's RESPONSE.md lines go."""
    for n, d in reversed(_round_dirs(job)):
        if _answered(d / "FINDINGS.md") or any(_answered(d / ("order-%d" % k) / "FINDINGS.md") for k in (1, 2)):
            return d
    return None


# ------------------------------------------------------------------ messages

def short(f: Dict[str, Any], width: int = 110) -> str:
    t = f["text"]
    return t if len(t) <= width else t[:width - 1].rstrip() + "…"


def how_to(job_name: str, ids: Sequence[str] = ()) -> str:
    """The exact commands that close a finding."""
    i = ids[0] if ids else "<id>"
    return ("fix %s, then record it: showtime review-respond %s --fixed %s \"what changed\"; or, to ship it as is, "
            "waive it with a one-line reason: showtime review-respond %s --waive %s \"why\" (a blocker only with "
            "the user's OK)" % ("each" if len(ids) > 1 else "it", job_name, i, job_name, i))


def summary(g: Dict[str, Any]) -> str:
    """'2 critic findings open: r1-B1 (blocker) ..., r1-S2 (should-fix) ...'."""
    op = g["open"]
    head = "%d critic finding%s open" % (len(op), "" if len(op) == 1 else "s")
    shown = ["%s (%s) %s" % (f["id"], f["severity"], short(f, 80)) for f in op[:3]]
    more = "; +%d more" % (len(op) - 3) if len(op) > 3 else ""
    return head + ": " + "; ".join(shown) + more


def gate_error(job: Path, g: Dict[str, Any]) -> Tuple[str, str]:
    """(message, hint) for the refusal at `job note --stage deliver`."""
    op = g["open"]
    lines = ["the job cannot be marked delivered: %d critic finding%s %s neither fixed nor waived" % (
        len(op), "" if len(op) == 1 else "s", "is" if len(op) == 1 else "are")]
    for f in op[:12]:
        lines.append("    %-9s %-10s round %d: %s" % (f["id"], f["severity"], f["round"], short(f)))
    if len(op) > 12:
        lines.append("    ... and %d more (showtime review-respond %s lists them all)" % (len(op) - 12, job.name))
    return "\n".join(lines), how_to(job.name, [f["id"] for f in op])


# ------------------------------------------------------------------ a critic's answer as text (review-findings)
# A critic sub-agent the host denies Write returns its answer in its reply; `showtime review-findings` saves
# that text as the round's FINDINGS.md once its shape is right, so the director never retypes it.

_START = re.compile(r"^\W*(SELF-REVIEW|VERDICT|PREFERENCE)\b", re.I)
_FENCE = re.compile(r"^\s*(```|~~~)")
# a timestamp: t=3.00s, or a range t=38.73-41.50s / t=38.73s-41.50s / t=38.73 - 41.50 s
T_PATTERN = r"\bt\s*=\s*(\d+(?:\.\d+)?)\s*(?:s\s*)?(?:[-\u2013\u2014]\s*\d+(?:\.\d+)?\s*)?s\b"
_T = re.compile(T_PATTERN, re.I)             # st.qa.pairwise.T_RE is the same pattern: group 1 is the start


def _filled(lines: Sequence[str]) -> int:
    return sum(1 for x in lines if x.strip())


def extract(text: str) -> Tuple[str, int]:
    """(the answer, non-blank lines left out): the fenced block that holds the answer when the reply wraps it in one,
    else everything from its first SELF-REVIEW / VERDICT / PREFERENCE line (a sentence of chat before it is
    not part of FINDINGS.md)."""
    lines = (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    i, n = 0, len(lines)
    while i < n:
        if _FENCE.match(lines[i]):
            j = i + 1
            while j < n and not _FENCE.match(lines[j]):
                j += 1
            block = lines[i + 1:j]
            if any(_START.match(x.strip().strip("`*")) for x in block):
                return "\n".join(block).strip("\n") + "\n", _filled(lines) - _filled(block)
            i = j + 1
            continue
        i += 1
    for k, ln in enumerate(lines):
        if _START.match(ln.strip().strip("`*")):
            body = "\n".join(lines[k:]).rstrip()
            return body + "\n", _filled(lines[:k])
    return "\n".join(lines).strip("\n") + "\n", 0


def _headings(text: str) -> List[str]:
    """The section words of an answer, upper case, in order (BLOCKERS, SHOULD-FIX, POLISH, VERDICT ...)."""
    out = []
    for raw in text.splitlines():
        line = raw.strip().strip("`").strip()
        if _BULLET.match(line):
            continue
        h = _HEAD.match(line)
        if h:
            w = h.group(1).upper()
            out.append("BLOCKERS" if w.startswith("BLOCKER") else "SHOULD-FIX" if w.startswith("SHOULD") else
                       "WOULD I POST" if w.startswith("WOULD") else w)
    return out


def shape(text: str, round_no: int = 1, order: Optional[int] = None) -> Tuple[List[str], List[str]]:
    """(problems, warnings) of a critic's answer against CRITIC.md's format. A problem means the answer
    cannot count (no verdict, no WOULD I POST line, a missing Blockers / Should-fix / Polish section);
    a warning is saved anyway (a finding without a timestamp, a pairwise finding that names no video)."""
    from . import review_state            # review_state imports this module
    problems: List[str] = []
    warnings: List[str] = []
    heads = set(_headings(text))
    posts = review_state.parse_would_post(text)
    if order is None:
        if review_state.parse_verdict(text) is None:
            problems.append("no readable VERDICT line (ship | ship after fixes | not ready -- one reason)")
        if "" not in posts:
            problems.append("no answered WOULD I POST THIS line (yes | no -- one reason)")
    else:
        # the parser review-verdict uses, so the two never disagree ("neither" is a tie, "X over Y" is X)
        from ..qa.pairwise import parse_findings
        if parse_findings(text)["preference"] is None:
            problems.append("no readable PREFERENCE line (X, Y or tie -- one reason)")
        for lab in ("X", "Y"):
            if lab not in posts:
                problems.append("no answered WOULD I POST %s line (yes | no -- one reason)" % lab)
    missing = [h for h in ("BLOCKERS", "SHOULD-FIX", "POLISH") if h not in heads]
    if missing:
        problems.append("no %s section (write it with `- none` when it is empty)" % ", ".join(missing))
    prefix = "r%d" % round_no if order is None else "r%do%d" % (round_no, order)
    for f in parse(text, prefix):
        if not _T.search(f["text"]):
            warnings.append("%s cites no timestamp (t=..s): %s" % (f["id"], short(f, 70)))
        if order is not None and f["video"] is None:
            warnings.append("%s names neither video ([X] or [Y]), so it counts for neither: %s" % (f["id"], short(f, 70)))
    if order is None and round_no > 1 and "PREVIOUS" not in heads:
        warnings.append("no PREVIOUS section: round %d answers each earlier blocker and should-fix by its id" % round_no)
    return problems, warnings
