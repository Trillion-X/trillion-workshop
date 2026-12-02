# tools/publish-articles/do-work/prove-a-published-article.py
#
# PURPOSE
#   Prove that one published article is live as its row says: its page answers, the page holds its title, its first
#   sentence and (when it has one) its course title, and its picture answers with bytes whose BLAKE3 is the picture's
#   Files identity (1f:<hex>). A workflow's last step runs it after the row is inserted, so "published" is read back
#   from the live site, never assumed.
#
# USE
#   python3 -I prove-a-published-article.py URL TITLE FIRST_SENTENCE COURSE_TITLE ORIGIN IMAGE_PATH PICTURE_IDENTITY
#   COURSE_TITLE may be empty (no course). Prints one JSON object on one line and exits 0 when every check holds,
#   1 when any check fails (so the workflow step fails and its on_failure edge is taken).
#
# NON-NEGOTIABLE INVARIANTS
#   1. Every fetch has a 30 second limit; a page that does not answer is a failed proof, never a wait.
#   2. Page text is compared after HTML entities are decoded, so an apostrophe in a title is not a false miss.
#   3. Nothing is written anywhere; the answer is the printed JSON alone.
import html
import json
import sys
import urllib.request

import blake3

LIMIT_SECONDS = 30


def fetch(address: str) -> tuple[int, bytes]:
    with urllib.request.urlopen(address, timeout=LIMIT_SECONDS) as reply:
        return reply.status, reply.read()


def main(argv: list[str]) -> int:
    if len(argv) != 7:
        print(json.dumps({"error": "give URL TITLE FIRST_SENTENCE COURSE_TITLE ORIGIN IMAGE_PATH PICTURE_IDENTITY"}))
        return 2
    url, title, first, course, origin, image, picture = argv
    page_status, page = fetch(url)
    text = html.unescape(page.decode("utf-8", "replace"))
    image_status, image_bytes = fetch(origin.rstrip("/") + image)
    answer = {
        "url": url,
        "http_status": page_status,
        "title_found": title in text,
        "body_found": first in text,
        "course_found": (not course) or course in text,
        "image_status": image_status,
        "image_matches_identity": "1f:" + blake3.blake3(image_bytes).hexdigest() == picture,
    }
    print(json.dumps(answer))
    held = page_status == 200 and image_status == 200 and all(
        answer[k] for k in ("title_found", "body_found", "course_found", "image_matches_identity"))
    return 0 if held else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
