"""tools/publish-articles/do-work/check-the-lesson-answers-the-question.py

PURPOSE
  Hold the pick of an article's question to what its lessons actually say. The shortlist rows come from the passages
  step: each question with its lesson passages in full and terms_found (its key terms, or their other words, that appear
  in those passages). The pick is one bounded judgment: for each question it answers yes or no to "does one of these
  passages answer this exact question", with the one sentence that answers it quoted word for word. This program checks
  the judgment against the text, so a yes cannot be taken on trust:
    - the chosen question is on the shortlist and has terms_found;
    - its verdict is yes, and a no for it refuses;
    - the quoted sentence (at least 8 words) is in one of that question's own passages, word for word once case,
      spacing and punctuation are set aside.
  A pick that fails any of these exits 1, so the workflow stops before anything is written or published.

USE
  python3 -I check-the-lesson-answers-the-question.py SHORTLIST_JSON PICK_JSON
  SHORTLIST_JSON: the passages step's rows ([{"row": {...}}] or [{...}]), each with id, terms_found and passages
  [{id, title, body}]. PICK_JSON: the pick's answer, with phrase_id and verdicts [{phrase_id, answers, quote}].
  Prints {"passed", "chosen", "quote_in", "verdicts", "faults"}.
"""
import json
import re
import sys

MIN_QUOTE_WORDS = 8


def words(text):
    return re.findall(r"[a-z0-9]+", str(text or "").lower().replace("’", "'").replace("'", ""))


def contains(body, quote):
    q = " ".join(words(quote))
    return bool(q) and q in " ".join(words(body))


def main():
    rows = [r.get("row", r) if isinstance(r, dict) else r for r in json.loads(sys.argv[1])]
    pick = json.loads(sys.argv[2])
    by_id = {r.get("id"): r for r in rows if isinstance(r, dict)}
    chosen = pick.get("phrase_id")
    verdicts = pick.get("verdicts") or []
    faults = []
    row = by_id.get(chosen)
    if row is None:
        faults.append(f"the chosen question {chosen} is not on the shortlist")
    elif not row.get("terms_found"):
        faults.append("none of the chosen question's key terms is in its passages")
    mine = [v for v in verdicts if isinstance(v, dict) and v.get("phrase_id") == chosen]
    quote_in = None
    if not mine:
        faults.append("the pick gave no verdict for the question it chose")
    else:
        v = mine[0]
        if str(v.get("answers", "")).strip().lower() != "yes":
            faults.append("the pick's own verdict says no passage answers the chosen question")
        quote = v.get("quote") or ""
        if len(words(quote)) < MIN_QUOTE_WORDS:
            faults.append(f"the quoted sentence has fewer than {MIN_QUOTE_WORDS} words")
        elif row is not None:
            quote_in = next((p.get("id") for p in row.get("passages") or [] if contains(p.get("body"), quote)), None)
            if quote_in is None:
                faults.append("the quoted sentence is not word for word in any of the chosen question's passages")
    checked = []
    for v in verdicts:
        if not isinstance(v, dict):
            continue
        r = by_id.get(v.get("phrase_id")) or {}
        q = v.get("quote") or ""
        checked.append({
            "phrase_id": v.get("phrase_id"),
            "answers": v.get("answers"),
            "quote_found": bool(q) and any(contains(p.get("body"), q) for p in r.get("passages") or []),
            "terms_found": r.get("terms_found") or [],
        })
    out = {"passed": not faults, "chosen": chosen, "quote_in": quote_in, "verdicts": checked, "faults": faults}
    print(json.dumps(out))
    return 0 if not faults else 1


if __name__ == "__main__":
    sys.exit(main())
