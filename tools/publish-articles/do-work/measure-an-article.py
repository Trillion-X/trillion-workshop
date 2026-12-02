# tools/publish-articles/do-work/measure-an-article.py
#
# PURPOSE
#   The measurable checks of one article before it is published, so no mind is spent on them: the title and the
#   description fit a search result, every section has a heading and words, the article has at least three sections,
#   the first sentence the proof step looks for is in the first paragraph, the short version has three lines, every
#   source names where it is from, and the last section sends the reader to the course when the article names one.
#   Word rules (banned words, dashes, the person's voice) are not here: tool:check-against-a-persons-rules-and-verdicts
#   judges those from the person's own rows.
#
# USE
#   python3 -I measure-an-article.py ARTICLE_JSON
#   Prints {"passed": bool, "failed": [{"check", "found"}], "measured": {...}} on one line; exits 0 when every check
#   holds and 1 when any fails, so the workflow step fails before publish.
#
# NON-NEGOTIABLE INVARIANTS
#   1. Every limit is in LIMITS below and nowhere else.
#   2. Nothing is read or written anywhere; the answer is the printed JSON alone.
import json
import sys

LIMITS = {"title_most": 70, "description_most": 160, "description_least": 70, "sections_least": 3, "short_version_lines": 3}


def parsed(value):
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def measure(a: dict) -> dict:
    failed = []
    title, description = a.get("title") or "", a.get("description") or ""
    sections = parsed(a.get("sections")) or []
    short = parsed(a.get("short_version")) or []
    sources = parsed(a.get("sources")) or []

    def check(name, holds, found):
        if not holds:
            failed.append({"check": name, "found": found})

    check("title-length", 0 < len(title) <= LIMITS["title_most"], len(title))
    check("description-length", LIMITS["description_least"] <= len(description) <= LIMITS["description_most"], len(description))
    check("sections", len(sections) >= LIMITS["sections_least"], len(sections))
    for i, s in enumerate(sections):
        words = " ".join(p.get("text") or " ".join(p.get("items") or []) for p in s.get("paragraphs") or [])
        check(f"sections[{i}] heading", bool((s.get("heading") or "").strip()), s.get("heading"))
        check(f"sections[{i}] words", bool(words.strip()), len(words))
    first_paragraph = (sections[0]["paragraphs"][0].get("text") or "") if sections and sections[0].get("paragraphs") else ""
    check("first-sentence-in-first-paragraph", bool(a.get("first_sentence")) and a.get("first_sentence") in first_paragraph, a.get("first_sentence"))
    check("short-version-lines", len(short) == LIMITS["short_version_lines"], len(short))
    for i, src in enumerate(sources):
        check(f"sources[{i}] named", all((src.get(k) or "").strip() for k in ("title", "label", "href")), src.get("title"))
    check("sources", len(sources) >= 1, len(sources))
    course = a.get("course_slug")
    if course:
        last = json.dumps(sections[-1] if sections else {}, ensure_ascii=False)
        check("course-link-in-last-section", f"/courses/{course}" in last, course)
    return {"passed": not failed, "failed": failed,
            "measured": {"title": len(title), "description": len(description), "sections": len(sections), "short_version": len(short), "sources": len(sources)}}


if __name__ == "__main__":
    answer = measure(json.loads(sys.argv[1]))
    print(json.dumps(answer, ensure_ascii=False))
    sys.exit(0 if answer["passed"] else 1)
