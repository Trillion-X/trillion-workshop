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
#   {"id": "<slug>|<field path>", "kind": "article", "field": "<field kind>", "text": ...}.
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

    def add(where, text, field):
        if isinstance(text, str) and text.strip():
            units.append({"id": f"{slug}|{where}", "kind": "article", "field": field, "text": text})

    for key, field in (("title", "title"), ("description", "description"), ("course_cta", "cta")):
        add(key, article.get(key), field)
    lede_seen = False

    def add_body(where, text):
        nonlocal lede_seen
        if isinstance(text, str) and text.strip():
            add(where, text, "body" if lede_seen else "lede")
            lede_seen = True

    sections = parsed(article.get("sections")) or []
    for i, section in enumerate(sections):
        add(f"sections[{i}].heading", section.get("heading"), "heading")
        for j, paragraph in enumerate(section.get("paragraphs") or []):
            add_body(f"sections[{i}].paragraphs[{j}]", paragraph.get("text"))
            for k, item in enumerate(paragraph.get("items") or []):
                add(f"sections[{i}].paragraphs[{j}].items[{k}]", item, "list_item")
    if not sections:
        for i, block in enumerate((article.get("body_markdown") or "").split("\n\n")):
            where = f"body[{i}]"
            text = block.strip()
            if text.startswith("#"):
                add(where, text.lstrip("#").strip(), "heading")
            elif text and all(line.startswith(">") for line in text.splitlines()):
                continue
            else:
                add_body(where, text)
    for i, line in enumerate(parsed(article.get("short_version")) or []):
        add(f"short_version[{i}]", line.get("text"), "summary")
    for i, source in enumerate(parsed(article.get("sources")) or []):
        add(f"sources[{i}].label", source.get("label"), "source_label")
        add(f"sources[{i}].title", source.get("title"), "source_title")
    return units


if __name__ == "__main__":
    print(json.dumps({"units": units_of(json.loads(sys.argv[1]))}, ensure_ascii=False))
