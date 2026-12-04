#!/usr/bin/env python3
# tools/draw-pages-in-a-layout/do-work/draw_pages.py
"""Draw a deck's pages as 1080x1350 JPEGs from the exact page text a person judged, in a layout the caller gives as DATA.

The tool adds no words of its own: every word drawn is a word of the `pages` text, and a line that is not a title, a
heading or a bullet is refused by name. The layout (`layout.css`) is the caller's; the tool adds only the structural classes
(`.p` the page, `.t` the title, `h2`, `ul`/`li`) and the page size.

One JSON request, from the file named as the first argument or from standard input:
  {"pages": "PAGE 1\\nA title with *marked words*\\n## ...", "layout": {"css": "...", "width": 1080, "height": 1350},
   "folder": "/absolute/folder", "pdf": false}
Output: the last line on standard output is {"files": [absolute NN.jpg paths in page order], "pages": N}, with
"pdf": "<folder>/pages.pdf" when the request asked for one (every page, one PDF page each at the page size, its words
kept as text so they print sharp), or
{"error": what to change} with exit status 1 (the same error is written to standard error).
"""
import base64
import glob
import html
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

DEFAULT_WIDTH, DEFAULT_HEIGHT = 1080, 1350
OVERFLOW_ROOM = 1500  # px rendered below a page, to find where its words end
PAGE_LINE = re.compile(r"^PAGE\s+(\d+)(?:\s+([a-z][a-z0-9-]*))?$")
MAX_RENDER_HEIGHT = 32000
MARKED = re.compile(r"\*([^*]+)\*")
CHROME_CACHE = Path.home() / "Library" / "Caches" / "ms-playwright"


class Refusal(Exception):
    """A request, page or page layout this tool refuses; the message says what to change."""


def parse_pages(text):
    """The judged line form -> [{"title": str|None, "blocks": [{"h2": str} | {"ul": [str, ...]}]}, ...] (one per PAGE)."""
    sections = []
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line:
            continue
        match = PAGE_LINE.match(line)
        if match:
            if int(match.group(1)) != len(sections) + 1:
                raise Refusal(f'line {number} "{line}": pages are numbered 1, 2, 3 in order; PAGE {len(sections) + 1} comes next')
            sections.append({"kind": match.group(2), "lines": []})
        elif not sections:
            raise Refusal(f'line {number} "{line}": the text must start with PAGE 1')
        else:
            sections[-1]["lines"].append((number, line))
    if not sections:
        raise Refusal("pages holds no PAGE line: start page 1 with a line PAGE 1")
    return [build_page(index, section["lines"], section["kind"]) for index, section in enumerate(sections, 1)]


def is_bullet(line):
    return line.startswith("- ")


def build_page(index, lines, kind=None):
    title = None
    if index == 1 and kind is None:
        if not lines or is_bullet(lines[0][1]) or lines[0][1].startswith("~ "):
            raise Refusal("page 1 needs its title on the line right after PAGE 1")
        title = lines.pop(0)[1]
    blocks = []
    position = 0
    while position < len(lines):
        number, line = lines[position]
        if is_bullet(line):
            items = []
            while position < len(lines) and is_bullet(lines[position][1]):
                text = lines[position][1][2:].strip()
                if not text:
                    raise Refusal(f"line {lines[position][0]}: a bullet needs words after its dash")
                items.append(text)
                position += 1
            blocks.append({"ul": items})
        elif line.startswith("~ "):
            filename = line[2:].strip()
            if not os.path.isabs(filename):
                raise Refusal(f"line {number}: an image needs an absolute local file path after '~ '")
            blocks.append({"image": filename, "line": number})
            position += 1
        elif position + 1 < len(lines) and is_bullet(lines[position + 1][1]):
            blocks.append({"h2": line})
            position += 1
        else:
            raise Refusal(f'line {number} "{line}" is not a title, a heading or a bullet: a heading is a line that a bullet follows')
    if title is None and not blocks:
        raise Refusal(f"page {index} has no words under its PAGE line")
    if title is None and not any("h2" in block or "ul" in block for block in blocks):
        raise Refusal(f"page {index} has no words under its PAGE line")
    return {"title": title, "blocks": blocks, "kind": kind, "index": index}


def keep_images(pages):
    """Freeze each explicitly named local image into the HTML; a later move cannot change a printed deck."""
    from PIL import Image
    for page in pages:
        for block in page["blocks"]:
            if "image" not in block:
                continue
            path = Path(block["image"])
            try:
                data = path.read_bytes()
                with Image.open(io.BytesIO(data)) as picture:
                    if picture.format not in ("PNG", "JPEG", "WEBP"):
                        raise Refusal(f"line {block['line']}: image must be a PNG, JPEG or WebP: {path}")
                    mime = Image.MIME[picture.format]
                    picture.verify()
            except (OSError, ValueError) as error:
                raise Refusal(f"line {block['line']}: image could not be read: {path}: {error}") from error
            block["data_uri"] = f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


def title_html(title):
    """The title escaped, with each *marked* span drawn inside <mark> (the stars are not drawn)."""
    parts = MARKED.split(title)
    return "".join(f"<mark>{html.escape(part)}</mark>" if index % 2 else html.escape(part) for index, part in enumerate(parts))


def page_body(page):
    if "frozen_html" in page:
        return page["frozen_html"]
    body = []
    if page["title"] is not None:
        body.append(f'<div class="t">{title_html(page["title"])}</div>')
    for block in page["blocks"]:
        if "h2" in block:
            body.append(f'<h2>{html.escape(block["h2"])}</h2>')
        elif "image" in block:
            body.append(f'<img class="i" alt="" src="{block["data_uri"]}">')
        else:
            body.append("<ul>" + "".join(f"<li>{html.escape(item)}</li>" for item in block["ul"]) + "</ul>")
    kind = f' {page["kind"]}' if page.get("kind") else ""
    return f'<div class="p{kind}" data-page="{page["index"]}">{"".join(body)}</div>'


def page_html(page, css, width, height):
    structure = f"html,body{{margin:0;width:{width}px}}.p{{position:relative;width:{width}px;height:{height}px}}"
    return f"<!doctype html><meta charset=utf-8><style>{structure}\n{css}</style>{page_body(page)}"


def print_pdf(chrome, pages, css, width, height, folder, print_layout=None):
    """Every page in one PDF, one PDF page each at the page size, drawn from the same page HTML as the pictures."""
    structure = f"html,body{{margin:0;width:{width}px}}.p{{position:relative;width:{width}px;height:{height}px;overflow:hidden}}"
    if print_layout:
        page_width, page_height = print_layout["full_size_in"]
        sheet_size = f"{page_width}in {page_height}in"
        print_css = (f"html,body{{width:{page_width}in}}.draw-sheet{{width:{page_width}in;height:{page_height}in;overflow:hidden}}"
                     f".draw-sheet:not(:last-child){{break-after:page}}"
                     f".draw-sheet>.p{{transform-origin:0 0;transform:scale({96 / print_layout['dpi']})}}")
    else:
        sheet_size = f"{width}px {height}px"
        print_css = ".draw-sheet:not(:last-child){break-after:page}"
    sheet = folder / "pages.html"
    sheet.write_text(f"<!doctype html><meta charset=utf-8><style>{structure}\n{css}\n{print_css}\n@page{{size:{sheet_size};margin:0}}</style>"
                     + "".join(f'<div class="draw-sheet">{page_body(page)}</div>' for page in pages), encoding="utf-8")
    pdf = folder / "pages.pdf"
    command = [chrome, "--headless", "--no-pdf-header-footer", f"--print-to-pdf={pdf}", sheet.as_uri()]
    try:
        subprocess.run(command, check=True, capture_output=True, timeout=600)
    except subprocess.CalledProcessError as error:
        raise Refusal(f"Chromium could not print the PDF: {error.stderr.decode(errors='replace')[-300:]}") from error
    if not pdf.exists():
        raise Refusal("Chromium wrote no PDF")
    return str(pdf)


def layout_of(request):
    layout = request.get("layout")
    if not isinstance(layout, dict) or not isinstance(layout.get("css"), str):
        raise Refusal('layout must be an object with a "css" string (the layout CSS from the person\'s format row)')
    if "<" in layout["css"]:
        raise Refusal("layout.css holds '<': the layout is CSS only, no markup")
    sizes = []
    for key, default in (("width", DEFAULT_WIDTH), ("height", DEFAULT_HEIGHT)):
        value = layout.get(key, default)
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise Refusal(f"layout.{key} must be a whole number of pixels, 1 or more")
        sizes.append(value)
    return layout["css"], sizes[0], sizes[1]


def fit_of(layout):
    rules = layout.get("fit", [])
    if not isinstance(rules, list) or len(rules) > 16:
        raise Refusal("layout.fit must be a list of at most 16 font-fit rules")
    for rule in rules:
        if not isinstance(rule, dict) or not re.fullmatch(r"[a-z][a-z0-9-]*", str(rule.get("kind", ""))):
            raise Refusal("each layout.fit rule needs a page kind")
        selector = rule.get("selector")
        if not isinstance(selector, str) or not selector.strip() or len(selector) > 300 or re.search(r"[{}<>]", selector):
            raise Refusal("each layout.fit rule needs a CSS selector without markup or braces")
        least, most = rule.get("min_px"), rule.get("max_px")
        if any(isinstance(value, bool) or not isinstance(value, int) for value in (least, most)) or not 1 <= least <= most <= 1000:
            raise Refusal("layout.fit min_px and max_px must be whole pixels, 1 <= min_px <= max_px <= 1000")
    return rules


def print_of(layout, width, height):
    setting = layout.get("print")
    if setting is None:
        return None
    if not isinstance(setting, dict):
        raise Refusal("layout.print must be {size_in: [width, height], bleed_in, dpi}")
    size, bleed, dpi = setting.get("size_in"), setting.get("bleed_in", 0), setting.get("dpi")
    def number(value):
        return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)
    if not isinstance(size, list) or len(size) != 2 or any(not number(value) or value <= 0 for value in size):
        raise Refusal("layout.print.size_in needs two positive inch sizes")
    if not number(bleed) or bleed < 0 or not number(dpi) or dpi <= 0:
        raise Refusal("layout.print needs a nonnegative bleed_in and a positive dpi")
    full = [value + 2 * bleed for value in size]
    if any(abs(inches * dpi - pixels) > 1 for inches, pixels in zip(full, (width, height))):
        raise Refusal("layout.print size plus bleed at its dpi must match layout.width and layout.height")
    return {**setting, "full_size_in": full, "dpi": dpi}


FIT_SCRIPT = r"""
addEventListener('load', async () => {
  const page = document.querySelector('.p');
  const answer = value => page.setAttribute('data-draw-fit', JSON.stringify(value.error ? value : {...value, html: page.outerHTML}));
  try {
    await document.fonts.ready;
    await Promise.all([...page.querySelectorAll('img')].map(image => image.decode()));
    const picked = RULES.map(rule => ({...rule, nodes: [...page.querySelectorAll(rule.selector)]}));
    if (picked.some(rule => !rule.nodes.length)) throw Error('a font-fit selector matches no text on this page');
    const set = (rule, px) => rule.nodes.forEach(node => node.style.setProperty('font-size', `${px}px`, 'important'));
    const overflow = () => {
      const box = page.getBoundingClientRect(), style = getComputedStyle(page);
      const edges = {left: box.left + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.paddingRight),
        top: box.top + parseFloat(style.paddingTop), bottom: box.bottom - parseFloat(style.paddingBottom)};
      const rects = [...page.querySelectorAll('img')].map(node => node.getBoundingClientRect());
      const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (!node.textContent.trim() || ['STYLE', 'SCRIPT'].includes(node.parentElement.tagName)) continue;
        const range = document.createRange(); range.selectNodeContents(node);
        rects.push(...range.getClientRects());
      }
      return Math.max(0, ...rects.flatMap(rect => [edges.left - rect.left, rect.right - edges.right,
        edges.top - rect.top, rect.bottom - edges.bottom]));
    };
    picked.forEach(rule => set(rule, rule.min_px));
    if (overflow() > 1) throw Error('content does not fit at the minimum font size; use fewer words or a different layout');
    const sizes = [];
    for (const rule of picked) {
      let low = rule.min_px, high = rule.max_px;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2); set(rule, mid);
        if (overflow() <= 1) low = mid; else high = mid - 1;
      }
      set(rule, low); sizes.push({selector: rule.selector, px: low});
    }
    answer({sizes});
  } catch (error) { answer({error: error.message}); }
});
"""


def fit_page(chrome, page, rules, css, width, height, scratch):
    applicable = [rule for rule in rules if rule["kind"] == page.get("kind")]
    if not applicable:
        return
    probe = scratch / f"{page['index']:02d}-fit.html"
    script = FIT_SCRIPT.replace("RULES", json.dumps(applicable).replace("<", "\\u003c"), 1)
    probe.write_text(page_html(page, css, width, height) + f"<script>{script}</script>", encoding="utf-8")
    try:
        measured = subprocess.run([chrome, "--headless", "--dump-dom", "--virtual-time-budget=5000", probe.as_uri()],
                                  check=True, capture_output=True, text=True, timeout=60)
    except subprocess.SubprocessError as error:
        raise Refusal(f"Chromium could not measure font fit on page {page['index']}: {error}") from error
    match = re.search(r'data-draw-fit="([^"]+)"', measured.stdout)
    if not match:
        raise Refusal(f"Chromium gave no font-fit result for page {page['index']}")
    answer = json.loads(html.unescape(match.group(1)))
    if "error" in answer:
        raise Refusal(f"page {page['index']}: {answer['error']}")
    page["fitted"] = answer["sizes"]
    page["frozen_html"] = answer["html"]


def find_chromium():
    """CHROME when set (it must run), else the newest Playwright chrome-headless-shell, else one on PATH."""
    named = os.environ.get("CHROME")
    if named:
        if not os.access(named, os.X_OK):
            raise Refusal(f"CHROME is set to {named}, which is not an executable: point it at a chrome-headless-shell binary")
        return named
    found = glob.glob(str(CHROME_CACHE / "chromium_headless_shell-*" / "chrome-headless-shell-mac-arm64" / "chrome-headless-shell"))
    if found:
        return max(found, key=lambda path: int(re.search(r"chromium_headless_shell-(\d+)", path).group(1)))
    on_path = shutil.which("chrome-headless-shell")
    if on_path:
        return on_path
    raise Refusal("no headless Chromium found: set CHROME to a chrome-headless-shell binary, or install one with "
                  "`npx playwright install chromium-headless-shell`")


def screenshot(chrome, page_file, png, width, height):
    command = [chrome, "--headless", "--hide-scrollbars", f"--screenshot={png}", f"--window-size={width},{height}",
               "--force-device-scale-factor=1", page_file.as_uri()]
    try:
        subprocess.run(command, check=True, capture_output=True, timeout=120)
    except subprocess.CalledProcessError as error:
        raise Refusal(f"Chromium could not draw {page_file.name}: {error.stderr.decode(errors='replace')[-300:]}") from error
    if not png.exists():
        raise Refusal(f"Chromium wrote no screenshot for {page_file.name}")


def words_end(png):
    """The row just below the last pixel that is not the page's background (the top-left pixel), or None when the page is blank."""
    from PIL import Image, ImageChops
    image = Image.open(png).convert("RGB")
    background = image.getpixel((0, 0))
    box = ImageChops.difference(image, Image.new("RGB", image.size, background)).getbbox()
    return None if box is None else box[3]


def page_words_end(chrome, page_file, tall, width, height):
    """Where a page's words end, measured on a window taller than the page: the window grows until the words fit in it."""
    room = OVERFLOW_ROOM
    while True:
        if height + room > MAX_RENDER_HEIGHT:
            raise Refusal(f"page content exceeds the {MAX_RENDER_HEIGHT}px measurement limit; use fewer words")
        screenshot(chrome, page_file, tall, width, height + room)
        end = words_end(tall)
        if end is None or end < height + room:
            return end
        room *= 2


def to_jpeg(png, jpg):
    if sys.platform == "darwin" and shutil.which("sips"):
        command = ["sips", "-s", "format", "jpeg", "-s", "formatOptions", "92", str(png), "--out", str(jpg)]
    elif shutil.which("ffmpeg"):
        command = ["ffmpeg", "-v", "error", "-y", "-i", str(png), "-q:v", "2", str(jpg)]
    else:
        raise Refusal("no JPEG converter: this needs sips (macOS) or ffmpeg on the computer")
    subprocess.run(command, check=True, capture_output=True, timeout=120)


def draw(request):
    if not isinstance(request, dict):
        raise Refusal("the request must be one JSON object")
    pages_text, folder = request.get("pages"), request.get("folder")
    if not isinstance(pages_text, str) or not pages_text.strip():
        raise Refusal('pages must be the judged page text as one string, starting with "PAGE 1"')
    if not isinstance(folder, str) or not os.path.isabs(folder):
        raise Refusal("folder must be an absolute path to the folder the pages are written into")
    css, width, height = layout_of(request)
    fit = fit_of(request["layout"])
    print_layout = print_of(request["layout"], width, height)
    pages = parse_pages(pages_text)
    keep_images(pages)
    chrome = find_chromium()
    scratch = Path(tempfile.mkdtemp(prefix="draw-pages-"))
    try:
        for number, page in enumerate(pages, 1):
            fit_page(chrome, page, fit, css, width, height, scratch)
            page_file = scratch / f"{number:02d}.html"
            page_file.write_text(page_html(page, css, width, height), encoding="utf-8")
            end = page_words_end(chrome, page_file, scratch / f"{number:02d}-tall.png", width, height)
            if end is None:
                raise Refusal(f"page {number} draws no visible words: check the layout's colours")
            if end > height:
                raise Refusal(f"page {number} runs past the page by {end - height} px; use fewer words")
        out = Path(folder)
        out.mkdir(parents=True, exist_ok=True)
        files = []
        for number in range(1, len(pages) + 1):
            page_file = out / f"{number:02d}.html"
            page_file.write_text((scratch / f"{number:02d}.html").read_text(encoding="utf-8"), encoding="utf-8")
            png, jpg = out / f"{number:02d}.png", out / f"{number:02d}.jpg"
            screenshot(chrome, page_file, png, width, height)
            to_jpeg(png, jpg)
            files.append(str(jpg))
        answer = {"files": files, "pages": len(pages)}
        if request.get("pdf") is True:
            answer["pdf"] = print_pdf(chrome, pages, css, width, height, out, print_layout)
        return answer
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def fail(message):
    sys.stderr.write(message + "\n")
    print(json.dumps({"error": message}))
    return 1


def main(argv):
    try:
        raw = Path(argv[1]).read_text(encoding="utf-8") if len(argv) > 1 else sys.stdin.read()
        request = json.loads(raw)
        # The native HOW row accepts the workflow's inline request on stdin and the existing {request: file} form.
        if isinstance(request, dict) and "request" in request:
            if set(request) != {"request"} or not isinstance(request["request"], str) or not request["request"]:
                raise Refusal("give either one request file or pages, layout and folder, not both")
            request = json.loads(Path(request["request"]).read_text(encoding="utf-8"))
        result = draw(request)
    except Refusal as refusal:
        return fail(str(refusal))
    except ImportError as error:
        return fail(f"Pillow is needed ({error}): run python3 -m pip install -U pillow")
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        return fail(f"could not draw the pages: {error}")
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
