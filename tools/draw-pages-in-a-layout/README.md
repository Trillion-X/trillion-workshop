# draw-pages-in-a-layout

A script a person's AI runs on the person's own computer. It draws a deck's pages as 1080x1350 JPEGs from the exact page
text that was judged, in a layout given as data. Nothing is drawn that was not judged: the tool adds no words, no footer,
no handle and no watermark, and it refuses a line it has no place for.

## The text form

- `PAGE n` starts page n, in order from 1. An optional kind, such as `PAGE 1 card`, adds that class to the page.
- On an untyped page 1 the line right after `PAGE 1` is the title. A typed first card follows the heading/bullet form. A text in the title between `*stars*` is drawn inside a mark; the stars are not drawn.
- A line starting `- ` is a bullet.
- A line that a bullet follows is a heading.
- `~ /absolute/path/to/scene.jpg` inserts that saved PNG, JPEG or WebP as `.i`. Its exact bytes are embedded in the HTML and PDF; a missing or invalid image is refused. No image is generated or downloaded.
- Any other non-empty line is refused, and the refusal names it with its line number.

## The request

One JSON object, in a file named as the first argument (or on standard input):

| field | meaning |
|---|---|
| `pages` | the judged text in the form above, one string |
| `layout` | `{css, width?, height?, fit?, print?}`: `css` is the CSS from the person's format row (CSS only: a `<` in it is refused); `width` and `height` default to 1080 and 1350 |
| `folder` | an absolute path; made when missing |
| `pdf` | `true` to also print every page into `folder/pages.pdf`, one PDF page each at the page size, words kept as text (for print and for sending as one file) |

The native HOW tool accepts those inline fields as JSON on standard input, matching the existing quote-deck workflow. The
older `{ "request": "/absolute/request.json" }` input and command-line request-file argument also work. The engine's HOW
answer explains how to run the command; it does not mean any pages were drawn. A waiting workflow step receives the actual
checked command result through its existing answer-back path.

`layout.fit` is a list of `{kind, selector, min_px, max_px}` rules. For the matching page kind, Chromium measures all text and
images against the page's padded content area, finds a fitting whole-pixel font size within the bounds and freezes those
inline sizes into the output. If the words and images cannot fit at the minimum, the page is refused. Nothing is deleted.

`layout.print` is `{size_in: [trim_width, trim_height], bleed_in, dpi}`. The full page includes bleed on every side and must
agree with the pixel dimensions at that DPI. For example, 825×1125 pixels at 300 DPI, a 2.5×3.5-inch trim and 0.125-inch bleed
prints as a 2.75×3.75-inch PDF page (198×270 points). Without print metadata, the existing CSS-pixel print size remains.

The tool styles only its structure: `.p` is the page (sized from `width` and `height`), `.t` the title, `h2` the headings,
and `ul`/`li` the bullets. The optional page kind is another class on `.p`; `.i` is a saved image. Everything else about how a
page looks is the layout's CSS. Drawing grants no rights to sell, publish or send its contents.

## The answer

The last line on standard output is `{"files": [absolute NN.jpg paths, in page order], "pages": N}`. Each page is also
written as `NN.html` and `NN.png` beside its JPEG. With `"pdf": true` the answer also has `"pdf": "<folder>/pages.pdf"`,
printed from `pages.html` (every page in one sheet). Nothing is written when any page is refused.

A refusal is `{"error": "..."}` with exit status 1, and the same text on standard error. Refusals:

- a line that is not a title, a heading or a bullet (named with its line);
- a page that runs past the page: `page N runs past the page by K px; use fewer words`. Each page is measured on a taller window, bounded at 32,000 pixels;
- a missing title on page 1, pages out of order, an empty page, a layout with `<` in its CSS, no headless Chromium (CHROME, Playwright's cache or PATH), no JPEG converter (sips on macOS, or ffmpeg).

## How it draws

Headless Chromium takes each page as a screenshot. The overflow check is the background-colour test: the colour of the top-left
pixel is the page's background, and the last row that differs from it is where the words end. The final screenshot is taken
at the page size, and sips (or ffmpeg) turns the PNG into a JPEG at quality 92.

## Run it

```
python3 -m pip install -U pillow
python3 tools/draw-pages-in-a-layout/do-work/draw_pages.py request.json
python3 tools/draw-pages-in-a-layout/test/test_draw_pages.py
```

The tests draw made-up notes pages and cards with saved fixture images, check separate font fits and physical PDF size,
and preserve the original text-page behavior. They skip with a reason when Pillow or a headless Chromium is missing;
skipped drawing tests are not a rendering acceptance. `test/draw-pages-in-a-layout.test.mjs` refuses skipped drawing tests,
checks the native input contract and checks that the row's run command names a file in this folder.
