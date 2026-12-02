# tools/publish-articles/do-work/units-of-an-article.py
#
# PURPOSE
#   Turn one article (the fields an articles row publishes) into the units tool:check-against-a-persons-rules-and-verdicts
#   judges, so every published word is checked against the person's rules before the row is written: the title, the
#   description (the page's meta description), the course call to action, every section heading, paragraph and list item
#   (or the body markdown's paragraphs when there are no sections), every short-version line, and every source's label and
#   title. A source's excerpt is a quote of a recording and is not the writer's words, so it is not a unit. A section's
#   {"quote": ...} block (a "> " line) is another person's words kept exactly as they said them, so it is not a unit
#   either: the person's voice rules (first person, no dashes, banned words) must never refuse or rewrite someone else's
#   quotation. The workflow's model check still reads the whole article, quotes included.
#
# USE
#   python3 -I units-of-an-article.py ARTICLE_JSON
#   ARTICLE_JSON is the article object as one argument. Prints {"units": [...]} on one line; each unit is
#   {"id": "<slug>|<field path>", "kind": "article", "text": ...}.
#
# NON-NEGOTIABLE INVARIANTS
#   1. Every published text field in the writer's own words is a unit; a field the page shows is never skipped, except
#      another person's words (a source excerpt, a quote block).
#   2. Nothing is read or written anywhere; the answer is the printed JSON alone.
import json
import sys


def parsed(value):
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def units_of(article: dict) -> list[dict]:
    slug = article.get("slug") or "article"
    units = []

    def add(where, text):
        if isinstance(text, str) and text.strip():
            units.append({"id": f"{slug}|{where}", "kind": "article", "text": text})

    for field in ("title", "description", "course_cta"):
        add(field, article.get(field))
    sections = parsed(article.get("sections")) or []
    for i, section in enumerate(sections):
        add(f"sections[{i}].heading", section.get("heading"))
        for j, paragraph in enumerate(section.get("paragraphs") or []):
            add(f"sections[{i}].paragraphs[{j}]", paragraph.get("text"))
            for k, item in enumerate(paragraph.get("items") or []):
                add(f"sections[{i}].paragraphs[{j}].items[{k}]", item)
    if not sections:
        for i, block in enumerate((article.get("body_markdown") or "").split("\n\n")):
            add(f"body[{i}]", block.lstrip("#").strip())
    for i, line in enumerate(parsed(article.get("short_version")) or []):
        add(f"short_version[{i}]", line.get("text"))
    for i, source in enumerate(parsed(article.get("sources")) or []):
        add(f"sources[{i}].label", source.get("label"))
        add(f"sources[{i}].title", source.get("title"))
    return units


if __name__ == "__main__":
    print(json.dumps({"units": units_of(json.loads(sys.argv[1]))}, ensure_ascii=False))
