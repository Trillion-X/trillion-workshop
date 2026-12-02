# find-outlier-videos-against-their-channel-median

A script a person's AI runs on the person's own computer. From a table of many channels' videos it writes the outliers: the titled videos that got at least 5 times their own source's median views and at least 10,000 views. It judges each video against its own channel's usual, so a small channel's breakout counts as much as a big one's.

## Files

| File | Purpose |
|------|---------|
| `what-this-tool-does-and-how-to-run-it.json` | The Workshop row `tool:find-outlier-videos-against-their-channel-median`: `on-your-computer`, with the command that runs it. |
| `part.json` | Nothing here is imported by other code. |
| `do-work/find_outliers.py` | The command. Writes the outliers table; the last line printed is `{"result": ...}` or `{"error": ...}`. |
| `do-work/reference_multiples.py` | `tool:measure-how-each-video-did-against-its-channels-usual`: for given videos, views over the median of the channel's newest videos of the same kind, read from the site's metadata; kept on the video's own row when a store is given. |
| `test/test_reference_multiples.py` | Runs it with a stand-in site reader and an in-memory store: same-kind medians, reasons for no multiple, reuse and re-measure by age, refusals. |
| `test/test_find_outliers.py` | Runs the command on made-up channels: the rule, the thresholds, columns by name, refusals. |
| `test/find-outliers.test.mjs` | Checks the row and runs the Python tests; skips, saying why, without python3. |

## How to run it

```
python3 -I tools/find-outlier-videos-against-their-channel-median/do-work/find_outliers.py videos.tsv outliers.tsv
python3 -I tools/find-outlier-videos-against-their-channel-median/do-work/find_outliers.py videos.tsv outliers.tsv \
  --min-ratio 3 --min-views 5000 --views-col view_count --title-col title
```

The input is tab-separated with one header line. By default its columns are: 0 source, 1 kind, 3 url, 4 views, 6 channel, 7 title. Each `--source-col`, `--kind-col`, `--url-col`, `--views-col`, `--channel-col` and `--title-col` takes a column number (0 is the first) or a header name.

A source's median counts every titled row of that source whose views are a whole number. The output columns are `ratio, views, kind, channel, source, median, n, url, title`, in the input's order; `n` is how many videos the median counts, and `median` keeps its half (1500.5) when the middle two views differ. Each line is one video: a quote mark is part of a title, never the start of a quoted field.

## How one video did against its own channel

```
echo '{"videos": ["https://www.youtube.com/watch?v=VIDEO_ID"]}' | python3 -I tools/find-outlier-videos-against-their-channel-median/do-work/reference_multiples.py
```

Each video's views are divided by the median views of its channel's 15 newest videos of the same kind (a video of 180 seconds or less is compared with the channel's shorts), the video itself left out. `latest`, `least`, `short_seconds`, `width`, `fresh_days` and `retry_days` change the rule and the reuse. With `store` (`sql`, `database`, `table`, and the column names when they differ from `video_id`, `views`, `extra`), kept multiples are read in one statement and new ones are written onto the video's own row; a video with no row is answered and named in `not_kept`.

## Tests

```
node --test tools/find-outlier-videos-against-their-channel-median/test/*.test.mjs
```
