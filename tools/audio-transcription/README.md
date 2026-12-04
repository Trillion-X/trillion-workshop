# tools/audio-transcription/

The audio-transcription package's local Whisper transcription with word times, as a Workshop tool, plus finding where Whisper looped and hearing only those windows again. The package's own files are copied unchanged, tests included. The new code is only the Workshop seam: the command, the loop finder, the tool row and their tests.

## Files

| File | Purpose |
|------|---------|
| `do-work/process-scripts/transcribe-audio.py` | Decodes any recording to 16 kHz mono and runs whisper.cpp with word segmentation and token timestamps. Reads token offsets, timestamps or start/end fields, joins word pieces and punctuation, and removes provider control tokens. Answers language, text, segments and words with an honest `timing_source` (`engine_token_timestamps`, `segment_bounds_fallback` or `segment_uniform_estimate`). Provider timestamps do not establish alignment accuracy. |
| `do-work/process-scripts/make-audio-transcription-records-from-command-output.py` | The package's record maker, unchanged. |
| `do-work/audio-master.mjs`, `do-work/submit-audio-transcription.ts`, `do-work/prepare-local-whisper-admission.py`, `do-work/README.md` | The rest of the package's `do-work`, unchanged. |
| `do-work/__tests__/` | The package's 39 tests, unchanged. |
| `runtime/local-whisper/` | The package's contained runtime contract and image recipe, unchanged. |
| `show/`, `things-to-store-and-run.json`, `entry-to-package-data-map.json` | The package's screen, its data and its entry map, unchanged; the package's tests read them. |
| `do-work/audio_transcription.py` | The seam: `transcribe` (runs the package's script and adds the recording's length, path and when it was made), `transcribe-many`, `find-loops`, `repair`, `repair-many`, `judge`, `index` and `text`. |
| `do-work/read_transcript_files.py` | `read-file` and `read-files`: a transcript file (srt, vtt, `## h:mm:ss.fff - h:mm:ss.fff` txt, `hh:mm:ss:ff` timecode txt at `--fps`, or a recognizer's json) into a words.json with `timing` word, segment or none; `read-files` reads every file of a list from a folder of their bytes. Moved from source-repo-a (`ports/read-transcript-files.json`). |
| `do-work/pick_transcript_files.py` | The transcript-like files of one root in an asset index, each joined to the person's file store by sha256 (the file store's answer as `--held` JSON, or a namespace sqlite copy read only); writes the list `read-files` takes. Moved from source-repo-a (`ports/pick-transcript-files.json`). |
| `do-work/caption_transcripts.py` | A channel download's YouTube json3 captions (`raw/json3`, `raw/meta`, `raw/flat-videos.jsonl`) into `transcripts/<id>.txt` paragraphs and `index.tsv`; the channel's label is an argument. Moved from source-repo-a (`ports/caption-transcripts.json`). |
| `do-work/find_whisper_quotes.py` | Each quote of `quote-check.tsv` cited from a whisper transcript, found by its exact words among `raw/whisper/<id>.json`'s word times and checked against its window (`--window-seconds`, 45). Moved from source-repo-a (`ports/find-whisper-quotes.json`). |
| `do-work/show_segments.py` | The segments of one words.json between two seconds. Moved from source-repo-a (`ports/show-segments.json`). |
| `ports/` | The port contract of each file moved from source-repo-a: its source, the byte-copy commit and what changed. |
| `read-data/transcript_reports.py` | Pure: when a recording was made (camera sidecar XML or file time), the index line and totals, the judge of a whole answer, and timed paragraphs. |
| `do-work/whisper_here.py` | Speech to text with word times: a drop-in for `mlx_whisper.transcribe(path, path_or_hf_repo=..., **options)` answering mlx_whisper's shape from the tool's hearing road (`hearing/`, engine `hearing`, chosen first wherever the tool's environment has it) or, where it is not installed, mlx-whisper, faster-whisper or openai-whisper (below). Moved from source-repo-a `tools/place-capabilities/whisper_here.py`@5a9ba39 (`ports/whisper-here.json`). |
| `do-work/wordtime.py` | `tool:time-words-in-a-recording`: runs the existing `whisper_here.py` provider with word timestamps and writes source-time word bounds; accepts a JSON request on stdin or the legacy positional command. Moved from source-repo-a (`ports/wordtime.json`). |
| `do-work/word_onsets.py` | `tool:move-word-starts-to-where-the-voice-starts`: a voice take's Whisper word starts moved to the first 10 ms above a silence line (default -45 dBFS), ends kept; with the take's line file, the script's spelling when the word counts agree (a hyphen split joined). One JSON request on stdin. Moved from a film's `narrator/tools/word_onsets.py`. |
| `test/test_word_onsets.py`, `test/word-onsets.test.mjs` | A made-up tone take with a start inside the pause, the silence line, the script spelling, a hyphen split, a count mismatch and the refusals. Needs numpy and soundfile. |
| `do-work/aligned-sound-of-a-video.mjs`, `test/aligned-sound-through-the-stream.test.mjs` | A recording's sound as a WAV whose time 0 is the video's time 0 (`start_s` says where its sound began): a Files stream address (`<base><identity>`) is read through the stream's sound-only file (`<identity>/audio`, live-namespace do-work/audio-only.mjs: only the sound's bytes), a local file by ffmpeg itself; both decoded by ffmpeg onto the timeline. A recording the stream makes no sound-only file of (no sound track, kept in fragments) is refused with the stream's reason, never read whole. |
| `hearing/` (`lib/hearing`, `setup/manifest.json`, `requirements.txt`, `LICENSE`, `source-adoption.json`) | The tool's one hearing road, adopted from Showtime 0.4.5 (MIT, Favio Vazquez; per-file record in `source-adoption.json`) as package `hearing`: 16 kHz prep, silent-track refusal, vocal separation under music, Parakeet-TDT through sherpa-onnx by default or faster-whisper with a filler prompt and Silero VAD, hallucination guards, filler gap scan, and `footage/refine.py` snap_words / snap_on_levels, the tool's one word-edge snapper (`do-work/wordtime.py` sound_bounds and `batch/bound_words.py` call it). `do-work/whisper_here.py` takes it first (engine `hearing`, its `hear` and `segments_of`), so the word timer, `transcribe_mlx.py` and the batch hear through it; media-composition's narration read-back and producer import it. It runs in the tool's own Python environment, never the system Python: `uv venv --python 3.12 ~/.local/share/tool-environments/audio-transcription`, then `uv pip install --python ~/.local/share/tool-environments/audio-transcription/bin/python -r hearing/requirements.txt` (every package pinned); the batch runs that Python by default. Weights download on first use into the model cache, never into the repo; `setup/manifest.json` keeps only the road's models and the tool card names their upstream release URLs. Its speaker turns are anonymous and off by default: who is speaking is named only by `tools/know-who-is-in-this` (voice and face). CrisperWhisper stays opt-in and off (Nyra Health Non-Commercial Research License). |
| `batch/transcribe-an-owners-recordings.mjs`, `batch/hearing_queue.py`, `test/transcribe-an-owners-recordings.test.mjs` | `tool:transcribe-an-owners-recordings` (workflow:transcribe-an-owners-recordings): many recordings from Files transcribed with segment times into the owner's own table in the shape `keep` names (DATA): kept sound (recording_sound row) read first, else `aligned-sound-of-a-video.mjs` through the Files stream's sound-only file; a recording with no sound gets the Files result sound_track and is never read again; one warm hearing process (`batch/hearing_queue.py`, the tool's hearing road through `whisper_here.hear`, in the tool's own Python) takes the queue; done.jsonl resumes a stopped run; new rows embedded at the end. |
| `read-data/whisper_loops.py` | Pure: what a loop is, the windows to hear again, moving a heard window into place, and the splice. |
| `read-data/hear-here.mjs` | The existing recording and link-reading flow. `hearLinkCaptions` runs with pinned programs in a container; `hearLinkWithPersonalModel` uses the existing scoped computer target. Link source media is never kept; the entire temporary directory is removed on success and failure. User originals are unchanged. |
| `read-data/hear-a-link.mjs`, `read-data/read-published-transcript.mjs`, `read-data/published-transcripts.json` | The existing `tool:hear-a-link` entry point now reads a publisher transcript first in a small container, with no native media programs. Provider addresses and embedded-data paths are declared as data. Only a missing transcript invokes the scoped native fallback through the existing host-actions owner. |
| `read-data/hear-a-link.json` | The link readers (the yt-dlp row: `info`, `captions`, `sound`, `search_path`, `update_hint`), the caption languages, the longest fetch and every word the AI reads. |
| `read-data/personal-hearing.mjs` | Binds speech execution to the existing `record-and-hear` target, requiring the model inside its folder and the exact granted programs. The engine remains the owner of permission and real-path checks. |
| `what-this-tool-does-and-how-to-run-it.json` | The public `tool:hear-a-link` alias supplies a portable default through the existing `invoke_with` and `listed_input` owners. Its adopted `tool:hear-a-link-by-source` execution row resolves `by_input` before kind admission: a container by default, or a computer run for explicit personal-model requests. Both use the same routing function and its declared native fallback. The recording rows retain their existing capabilities. |
| `src/account-transcription.mjs` | `tool:transcribe-file` on the account side, moved byte for byte from Trillion-X/trillion (`moved-from.json`): hears one audio or video file in the person's Trillion files (a video through its sound alone), long files in pieces, and keeps the transcript with every word's own seconds beside the file; a kept transcript with word timings is reused. Its meeting hearing options come from `tools/record-voice-and-meetings/read-data/meeting-settings.mjs`. |
| `src/transcript-words.mjs` | The one shape a transcript is kept in (`text`, `segments` with `words`, `language`); a word or segment without finite times is dropped, never given guessed ones. |
| `moved-from.json` | Each moved file's source path, commit and identities. |
| `part.json` | Public: `src/account-transcription.mjs` and `src/transcript-words.mjs`, which trillion-apps imports (the meeting settings and transcript tests of its screens), and `do-work/whisper_here.py`, which film scripts moved from source-repo-a import in place of `mlx_whisper`. |
| `test/audio-transcription-seam.test.mjs` | Runs the seam on a tone made with ffmpeg and a stand-in `whisper-cli` that loops the way Whisper does. |
| `test/test_whisper_loops.py`, `test/test_transcript_reports.py`, `test/fake_whisper_cli.py` | The pure readers, and the stand-in recognizer. |
| `test/test_whisper_here.py`, `test/whisper-here.test.mjs` | The engine chooser with every engine a stand-in module: the order and `WHISPER_BACKEND`, the model names, each engine's options and answer, and that no Python here imports `mlx_whisper` but the chooser. The `.mjs` runs it in `npm test`. |
| `ports/whisper-here.json` | The port contract of `do-work/whisper_here.py` (`ports/feature-files.json`). |
| `test/test_transcript_files.py`, `test/transcript-files.test.mjs` | The five moved readers and `judge --durations` / `text --header`, run as commands on made-up files. |
| `test/test_probe_duration.py` | A recording's length read from the granted ffmpeg when ffprobe cannot start. |
| `test/hear-a-recording.test.mjs` | A recording read by name through a fake host, heard in the run's folder and removed; a file above the size one run reads is refused; the seam's answer. |
| `test/hear-a-link.test.mjs` | Captions win, no captions is heard, and every road with no words says why (the product repo's `test/hear-a-link.test.mjs`, its assertions kept). |
| `test/hear-in-pieces.test.mjs` | A long recording heard in pieces: each piece's words keep their seconds from the start of the whole file (moved with `src/account-transcription.mjs`). |

## Word-time a recording

Send one JSON object on stdin to `do-work/wordtime.py`, for example `{"source":"./take.wav","out":"./take.words.json","from":100,"to":130}`. The optional `model` defaults to `mlx-community/whisper-large-v3-turbo`. Each window is decoded with `condition_on_previous_text` off (a request may set it true): with it on, Whisper can repeat one phrase until the recording ends and pile those words on the last second; on 112 lesson videos 18 transcripts had such a pile (up to 224 words) and none did with it off. It uses `whisper_here.py` for the selected local engine and writes word times in source seconds. The legacy positional command remains available. Each word's start and end are then set from its own sound (`sound_bounds`): an end moves on while the sound stays at or over `sound_floor_db` (default -45 dBFS) and back while it is under it, never past the next word's start; a start the same way, never before the previous word's end; levels of `level_window_s` (default 0.005 s) windows. Whisper's times are kept as `start_heard` and `end_heard` when they move, and the output says `bounds: {by: sound, floor_db}`; `"sound_bounds": false` keeps Whisper's times. Why: Whisper's ends run early by up to 0.18 s (an "okay?" ended at 295.88 s stays loud to 296.00 s and is under -45 dB only at 296.055 s), so a handle on the next span carried its tail.

## How to run it

```
brew install whisper-cpp ffmpeg
python3 do-work/audio_transcription.py transcribe --audio ./take.wav --out ./take.json --model-path ./ggml-tiny.en.bin
python3 do-work/audio_transcription.py find-loops --transcript ./take.json
python3 do-work/audio_transcription.py repair --transcript ./take.json --audio ./take.wav --model-path ./ggml-tiny.en.bin

python3 do-work/audio_transcription.py transcribe-many --recordings ./card --pattern '*.MP4' --out-dir ./transcripts --workers 3 --max-load 80 --model-path ./ggml-tiny.en.bin
python3 do-work/audio_transcription.py repair-many --transcript ./transcripts/*.json --workers 2 --model-path ./ggml-tiny.en.bin
python3 do-work/audio_transcription.py index --transcripts ./transcripts
python3 do-work/audio_transcription.py judge --transcript ./transcripts/*.json
python3 do-work/audio_transcription.py text --transcript ./transcripts/C0001.json --out ./C0001.txt
python3 do-work/audio_transcription.py judge --transcript ./raw/whisper/*.json --durations ./index.tsv --duration-column duration_s
python3 do-work/audio_transcription.py text --transcript ./raw/whisper/v1.json --out ./v1.txt --title 'A title' --header 'https://example.com/v1' --duration 300

python3 do-work/read_transcript_files.py read-file --file ./talk.srt --out ./talk.words.json
python3 do-work/pick_transcript_files.py --assets ./assets.jsonl --root my-drive --held ./held.json --out ./list.tsv
python3 do-work/read_transcript_files.py read-files --list ./list.tsv --bytes ./bytes --out-dir ./words --root my-drive --origin my-store
python3 do-work/caption_transcripts.py --corpus ./channel --channel 'Channel label'
python3 do-work/find_whisper_quotes.py --corpus ./channel
python3 do-work/show_segments.py ./words/clip.words.json 0 60
```

Options: `--whisper-cli PATH`, `--ffmpeg PATH`, `--out FILE` (for `repair`; default is in place). The model file is the person's own choice; a larger one hears better.

## Whisper on whatever engine the computer has

`do-work/whisper_here.py` is for Python that hears with Whisper itself rather than through whisper.cpp. Call `whisper_here.transcribe(audio, path_or_hf_repo="mlx-community/whisper-large-v3-turbo", word_timestamps=True, ...)` where you would call `mlx_whisper.transcribe`.

- `WHISPER_BACKEND=mlx|faster|openai` picks the engine; any other value is refused with the three names. Otherwise the first that imports runs, in this order: `mlx` (mlx-whisper, Apple silicon only), `faster` (faster-whisper: CTranslate2 on cuda or cpu, the same weights converted), `openai` (openai-whisper: torch on cuda, mps or cpu). A computer with none is told to install one.
- The model is named the mlx way and mapped for the others: `mlx-community/whisper-large-v3-turbo` is `large-v3-turbo`, `mlx-community/whisper-small-mlx` is `small`.
- `verbose` is dropped. mlx-whisper gets every other option; the others get only `language`, `word_timestamps`, `condition_on_previous_text`, `initial_prompt`, `temperature`, `no_speech_threshold` and `compression_ratio_threshold`. faster-whisper runs on `WHISPER_DEVICE` (default `auto`), and its segments carry `words` only when `word_timestamps` was asked.
- `result["engine"]` says which engine made the answer (`mlx_whisper`, `faster-whisper` or `openai-whisper`): word times from another engine are close to mlx-whisper's but not the same bytes.

## Loops

- A segment is a loop when one sentence fills at least half of it and is said at least four times, or when it says exactly what the segment before it said.
- Loop segments less than 15 seconds apart join into one window, padded 4 seconds each side and kept inside the recording. A window is heard again when it holds four or more loop segments or lasts 8 seconds or more.
- Each window is cut from the recording and heard again with whisper.cpp's context off (`-mc 0`). The package's own `normalize_whisper_json` reads the answer, so the words carry the same `timing_source`. A segment that still loops is left out, with its words. Any loop that survives elsewhere is removed and kept in `removed_hallucinated`. `repaired_windows` records the windows, and a transcript that has it is not repaired twice. Segments are numbered again and `full_text` is made again.

## Many recordings, and what to trust

- `transcribe-many` writes `<name>.json` for every file in `--recordings` that matches `--pattern`, skips one already written, hears `--workers` at once and waits while the 1-minute load average is above `--max-load`. Every transcript also carries `source` (the recording's path), `recorded_at` and `recorded_at_from`: the `CreationDate` of a camera's sidecar XML beside the recording (`<stem>M01.XML` or `<stem>.XML`), else the file's modified time.
- `repair-many` repairs each transcript from the recording its `source` names; one without a `source` is refused by name.
- `index` writes `index.tsv` (name, duration, words, segments, first line) and prints recordings, hours, silent ones, segments and words.
- `judge` rejects a whole answer when one segment's text is a quarter or more of all segments and said three or more times, one run of four words comes back at least max(6, half the minutes) times, under 18% of more than 40 words are different words, there are under 30 words a minute, or more than half the segments carry a no-speech probability over 0.6 (when the recognizer gives one). It names each reason.
- `judge` and `text` take the recording's length as `--duration` when the transcript does not carry it (a recognizer's raw answer); `judge --durations LIST.tsv` reads each one's from a list (`--id-column`, default `id`, matched to the transcript's file name up to its first dot; `--duration-column`, default `duration`).
- `text` writes `# title`, the source, a blank line, then `[m:ss] paragraph` lines (`--header LINE`, repeated, replaces the source and transcript lines), a new paragraph at the first segment 30 seconds (`--paragraph-seconds`) after the last began. It refuses a transcript `judge` rejects, unless `--even-if-rejected`.

## Reading a public talk and releasing its temporary media

Call `tool:hear-a-link` with `{ "url": "https://www.ted.com/talks/a_sample_talk" }`. Provider rules in `published-transcripts.json` route supported talks to their published transcript page. The current TED page embeds `__NEXT_DATA__` with a transcript translation, recording identity and ordered cue starts. The reader checks the requested language and matching recording identity, preserves all cues and reports that segment ends use the next cue start. It does not mistake a page description or an absent translation for a transcript. It reads through the existing public-address and DNS owner, caps the response, checks every redirect, and leaves publisher denials and throttles visible.

A direct transcript returns before a native reader or speech program is needed. When no transcript is available, the same invocation calls the `captions` variant of `tool:hear-a-link-with-a-link-reader` through the run's one declared tool right. That container operation uses pinned companions and `--skip-download`; it needs no personal program or model grant. Confirmed caption absence is a distinct internal `{needs_hearing: true, reason: "no_matching_captions"}` result. A failed caption request remains a failure.

To allow speech recognition, call the same public tool with `execution: "personal-model"`, `model_path`, and `computer["start-a-program"]` naming `{program_kind: "record-and-hear", program, whisper, models}`. The alias applies its default first and the caller's explicit mode over it. The existing `by_input` owner then selects computer admission before a process starts. A global call can therefore be declined by a computer without that capability and reach an eligible computer through the existing routing owner, with no caller pin required. The adopted execution row retains its own package layout, output selector and one nested-tool right; no alias chain or new router implementation is introduced.

Both execution modes still prefer publisher text and captions. Only confirmed caption absence in personal-model mode selects the fallback row's personal-model variant. A portable request with no available words gives the exact mode and grant needed for a subsequent call; it never starts personal hearing on whichever computer answered first. Extra model fields remain harmless when publisher text or captions satisfy a portable request. Whisper and FFmpeg are bound to the granted target's programs. The model must be inside the granted folder both lexically and after resolving symlinks; only the admitted personal process inspects those filesystem paths. A URL-only request never enters a personal grant or model check.

The yt-dlp commands ignore user configuration and disable the persistent cache, and audio extraction explicitly discards the downloaded video. The complete operation-owned folder is removed in `finally`, after its result has been assembled or when any step fails. No local media path is returned to a downstream consumer. A workflow that needs a retained source recording uses the media-ingest operation instead; this transcription operation neither retains a video nor removes a person's original.

When the host explicitly provides `SSL_CERT_FILE` or `SSL_CERT_DIR`, the native reader uses yt-dlp's system-trust compatibility option while certificate verification stays enabled. Otherwise it keeps yt-dlp's default certificate store. Certificate failures preserve their cause; generic update advice in yt-dlp's error text is not classified as a website refusal. An access refusal also does not establish that a reader is stale. Transcription and channel listing preserve the refusal and point to the selected reader's owner: a required update to a runtime-pinned reader goes through its checked pin in `pinned-files.json` and source installation, not an unrelated ambient package installation. Neither path retries a refused request through a different reader or speech branch.

`published-transcript-routing.test.mjs` checks the actual entry-point descriptor, direct routing without the native fallback, language and recording identity, timing, missing transcripts, denial handling and redirect boundaries. `native-link-dispatch.test.mjs` runs both actual variant entry points through the packaged-row harness, checks grant and model bounds, distinguishes absence from failure, and observes cleanup. `hear-a-link.test.mjs` executes caption and audio paths and observes cleanup after success, transcription failure and a partial download. `hear-a-recording.test.mjs` checks that a placed original remains unchanged. The router and fallback row samples also run through the same package and selector harness used by other Workshop process rows.

## Not ported

- `built-stored-bytes/` and `.bitfield-entry-scope/`: the package's build outputs.
- The package's `compute.process` wiring: the Workshop row runs the same script directly on the person's computer instead of inside the package's contained runtime.

## Dependencies

**Depends on:** `tools/workflows` (`do-work/run-a-function.mjs`, `read-data/host-actions.mjs`) for the computer rows; Python 3.10 or later, ffmpeg (ffprobe when it can start), `whisper-cli` (whisper.cpp) and a ggml model file. `do-work/whisper_here.py` needs one of mlx-whisper, faster-whisper or openai-whisper, installed by the caller; its tests need none. The package's own tests need Node.

**Depended on by:** `what-this-tool-does-and-how-to-run-it.json` (`tool:hear-a-recording`, `tool:hear-a-link`, `tool:transcribe-audio-and-repair-whisper-loops`, `tool:read-transcript-files-and-captions-into-timed-words`); `tools/listen-for-a-while` runs `do-work/audio_transcription.py transcribe` on each piece.
