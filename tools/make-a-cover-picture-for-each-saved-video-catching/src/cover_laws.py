#!/usr/bin/env python3
# tools/make-a-cover-picture-for-each-saved-video-catching/src/cover_laws.py (moved from ai-command-center .claude/hooks/lib/cover_laws.py)
"""The cover laws: the one check every made cover (thumbnail) must pass before anything is paid for or kept.

Purpose
    Dec 3 2026: the person went through every cover made for their channel and called them "horrible copy" and "overlcy
    ulgy too muc stuff going on". They had been written as free prose for the cover maker's generate call: lesson jargon and
    step labels (LET IT HANG, 1. HIPS TUG THE ARM, PART 1), two stacked pictures, tournament boards, credit lines and arrows,
    while 3380 measured creator covers sat unread in the person's thumbnail_references list. The same day, remaking a
    measured reference with their persona (the cover maker's recreate call) gave covers they called "much better".
    They then asked that these laws can never be broken again and that a check rejects any cover that breaks them.

Who reads this module (one source; never copy the laws elsewhere)
    - workflow:make-one-piece-of-content-from-audience-to-publish, steps titles-and-hooks#cover-laws and titles-and-hooks#covers
    - .claude/hooks/pikzels-covers-only-from-the-cover-step.py (the guard on every agent command on this Mac)
    - .claude/hooks/lib/pikzels_covers_audit.py (the after-the-fact audit of every Pikzels generation)

The laws, for each cover
    1. It remakes a measured reference: cover_reference names a thumbnail_references row handed to the run.
    2. cover_words are 1 to 4 words.
    3. cover_words carry no step number, no 'part', no 'step', no colon.
    4. cover_words add to the title: at most one content word shared with it.
    5. One picture: the prompt asks for no split screen, second view, two views, inset, panel, logo, credit, arrow, swoosh,
       motion line, sponsor or banner (a negation such as "no logos" is allowed).
    6. The cover field says only what the picture shows. It is a published line (check-published-words reads it since
       Workshop a015863b33b), so it never talks about the title, the opening, the hook, the episode or what the cover
       does ("It answers the title's question", "poses the question my opening asks"). Dec 4 2026: short-form run 1796400558
       was refused at check-words#judge-refused for exactly that sentence.

check(titles, reference_ids) -> list of {title, law, saw}; empty means every cover passed.
"""
from __future__ import annotations

import re

STOP = set("the a an and or of to in on for with you your my i is it this that what how why if do does dont from by be are "
           "was at as not no".split())
BUSY = re.compile(r"\b(split|side[- ]by[- ]side|second (?:view|picture|panel|image)|two (?:views|panels|pictures)|inset|panels?|"
                  r"logos?|credits?|credit line|arrows?|swoosh|motion lines?|sponsors?|banners?)\b", re.I)
MAKERS_NOTE = re.compile(r"\b(title'?s?|opening|hook|episode|thumbnail|answers?|poses?|asks?|promises?|names? the|"
                         r"adds? (?:to|the)|the question|cover)\b", re.I)
LABEL = re.compile(r"(^|\s)\d+[.)]|\bpart\b|\bstep\b|:", re.I)


def content_words(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z']+", str(text or "").lower())} - STOP


def busy_parts(prompt: str) -> list[str]:
    """Each busy-picture word the prompt asks for; one written after a 'no' or 'without' within six words is a negation."""
    found = []
    for m in BUSY.finditer(str(prompt or "")):
        before = str(prompt)[max(0, m.start() - 60):m.start()].lower()
        if re.search(r"\b(no|without|never|not|nothing|zero)\b(?:\W+\w+){0,6}\W*$", before):
            continue
        found.append(m.group(0))
    return found


def check(titles: list[dict], reference_ids) -> list[dict]:
    refs = set(reference_ids or [])
    broken = []
    for t in titles or []:
        name = t.get("text") or t.get("id") or "(untitled)"
        words = str(t.get("cover_words") or "").strip()
        if not refs or t.get("cover_reference") not in refs:
            broken.append({"title": name, "law": "1 the cover remakes a measured reference handed to the run", "saw": t.get("cover_reference")})
        if not 1 <= len(words.split()) <= 4:
            broken.append({"title": name, "law": "2 cover_words are 1 to 4 words", "saw": words})
        if LABEL.search(words):
            broken.append({"title": name, "law": "3 cover_words carry no step number, part, step or colon", "saw": words})
        shared = content_words(words) & content_words(t.get("text"))
        if len(shared) > 1:
            broken.append({"title": name, "law": "4 cover_words add to the title, sharing at most one word", "saw": sorted(shared)})
        busy = busy_parts(t.get("cover_prompt"))
        if busy:
            broken.append({"title": name, "law": "5 one picture: no split, second view, inset, panel, logo, credit or arrow", "saw": busy})
        notes = sorted({m.group(0).lower() for m in MAKERS_NOTE.finditer(str(t.get("cover") or ""))})
        if notes:
            broken.append({"title": name, "law": "6 the cover field says only what the picture shows", "saw": notes})
    return broken


def messages(broken: list[dict]) -> list[str]:
    return [f"{b['title']}: {b['law']} (saw {b['saw']})" for b in broken]
