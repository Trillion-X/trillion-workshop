# generate-speech

A script a person's AI runs on the person's own computer. It makes speech from text with a provider command the person names (a hosted voice service's caller or a voice program on the computer) and keeps what the command returns. The voice and the service are the person's choice, never in the code. When there is no text, no provider, or the provider fails or answers without audio, the result is an error that says so; nothing is ever made up.

It also says words in the person's chosen natural voice with a speech model on their computer (`tool:say-with-a-voice-model`) and makes a voice from a recording of them (`tool:voices`), both `computer` rows run by the engine. Neither reads or keeps records: their Voices and Where Trillion speaks rows are handed in as input and the made voice is returned as a row for their AI to keep in a store. Moved from the product repo's `computer/speak.mjs` and `computer/speak-with-mlx.py`.

The speech row hands `out/speech/said.wav` to the engine's existing declared Files output owner. Its original process result binds that single file's name, byte length and BLAKE3 identity; `file` remains the identity string callers use. The producer does not upload or invent a Namespace name. The engine returns the result only after Files persistence succeeds, keeps the private output while delivery is unavailable, and retries the original request key from its existing process journal without generating another sound. Scratch references are removed when the producer returns. The optional engine-generated kept name belongs to the engine's Files metadata, outside the producer's result.

This uses the native original-result-bound output contract from commit `8149251edeefa95010d2658ce28b8a229b23f46f`. The focused producer tests and the row's stand-in-program run prove the source handover. They do not establish an installed native release, real speech synthesis, account storage or public retry success.

## Files

| File | Purpose |
|------|---------|
| `what-this-tool-does-and-how-to-run-it.json` | `tool:generate-speech`: `on-your-computer`, with the command that fetches it and runs it. `tool:say-with-a-voice-model` and `tool:voices`: `computer` rows with no capability yet (see Not yet), run by `tools/workflows/do-work/run-a-function.mjs`. |
| `read-data/speak.mjs` | `say` (takes the person's Voices and places rows as input `voices` and `places`; reads no records), answering with the `voice_model` (the model id that made the sound, such as `mlx-community/Ming-3.0-tts-tiny-bf16`) beside `engine`, so every row a keeper writes for a speech file can record it and the grade rule that reads it (`grade_rule:one-voice-model-is-ming-tiny-with-sound-tags`) judges it, and `voices`, run as functions by `tools/workflows/do-work/run-a-function.mjs`: the voice order (asked, else the place's or the chosen voice, else the shared voices), the one clone engine every voice made from a recording is said with (`cloneEngine`, `engineFor`: Ming-3.0-TTS Tiny BF16, one sentence a call, sound tags such as `[Laughter]` allowed in the words), the voice and speed of a place, saying into the run's folder and handing the sound to the declared output, and making a voice from a recording on this computer (the row and its reference sound are the answer). |
| `read-data/speak.json` | The speech programs and engines (exactly one engine takes a reference: the clone engine, with its delivery contract of sound tags and controls), the shared voices, the Voices and Where Trillion speaks list definitions, the speed scale, loudness, how a reference is picked, where a sound is kept, and every word. |
| `do-work/speak-with-mlx.py` | The speech program: says a request with mlx-audio (`say`) or picks a reference stretch from a recording with mlx-whisper's word times (`reference`), once per request. |
| `do-work/say-lines.mjs` | Says many lines in one run on this computer (`sayLines` in `read-data/speak.mjs`): `{ lines: [{ line, text }], voice?, place?, voices?, places?, out_folder }` on standard input, `{ result: { said } }` on the last line, each line's sound in `out_folder/<line>.wav` with its BLAKE3 identity, byte length, day made and Files name. Every line keeps its words when it is made: after the model is closed, `tool:time-words-in-a-recording` (audio-transcription `wordtime.py`, `speak.json` `word_times`) times each line and `out_folder/<line>.words.json` is written beside it as `{source: its Files identity, words: [{text, start, end}]}`, the cutter's words file, so a cut can hold its boundaries between the line's words; a line whose words cannot be timed fails the call (Dec 10 2026: eleven voice lines of the forehand short had no saved words). One warm program (`speak.json` `warm`) loads the model once (`speak-with-mlx.py lines`); measured 2026-12-02: 4 lines in 59-82 s at load average 83-119, where one program a line took 55-60 s a line. A workflow step on this computer runs it directly. |
| `do-work/say-lines-until-heard.mjs` | The way every line is said in the person's voice: says each line (`sayLines`), hears each take with `read-data/hear_a_take.py`, keeps the first take heard exactly as written and says the others again, up to `read-data/hear-takes.json` `takes_max`; a line no take matches is refused, never kept. `{ lines: [{ line, text, context? }], ..., out_folder, takes_max? }` on standard input (as `say-lines.mjs`, plus `context`: a sound file whose last seconds come just before the line), `{ result: { said, refused } }` on the last line, exit 1 when any line is refused. Kept takes are `out_folder/<line>.wav`, every take tried stays in `out_folder/take-<n>/`. Why (Dec 2 2026): a clone line read right alone was heard as "started" for "start it" in the cut three times; 1 of 3 new takes was heard right. The clone model is read from the person's settings row grade-and-repair-speech-audio (`clone_model`, the row `clone_speech.py` loads), given as `settings` or `settings_file`; a request without it is refused and no model of this tool's own stands in, so every clone line of a piece is said by one model. |
| `read-data/hear_a_take.py` | Hears one take three ways with whisper large-v3-turbo: whole (its words must equal the line's), its first `head_s` seconds alone (the start of the line, the last word may be cut), and after the `context` file's last `context_lead_s` seconds (the line's words as one run). Prints `{heard, matches, heard_as_written}`. Its decisions are pure functions (`words`, `is_start_of`, `holds_run`, `judge`). |
| `read-data/hear-takes.json` | `takes_max`, `head_s`, `context_lead_s`, the model, the Python that runs the hearer and `spoken_forms`, each with why. |
| `test/say-lines-until-heard.test.mjs`, `test/test_hear_a_take.py` | A line is kept from its first take heard as written, said again while not, refused after `takes_max`; "started" for "start it" fails the window and the context. |
| `do-work/speak-aloud.mjs` | The Mac app's road to say one notice out loud, started by the role `speak-aloud` (`part.json` `roles`) with the request on standard input: `--out <file.wav> --answer <file.json>` and `{ text, voice?, place?, voices?, places? }` make the sound with `sayHere`; `--unsaid` and `{ notice, title, why, hours }` answer `{ tool, input }`, the `speak.json` `unsaid` row to report a notice that could never be said, which the caller runs. It reads and writes no store and holds no key. Moved from the app's `computer/speak.mjs`. |
| `test/speak-aloud.test.mjs` | The Mac app's road: `--unsaid` hands back the tool and input to report a notice, a request with no words is refused, and the road imports no records door. |
| `test/speak.test.mjs` | Voice order, strict voices, the one clone engine (an old voice row naming a retired engine is said with it; a sound tag is said only by an engine with a delivery contract), fallback reasons, missing/empty/oversized outputs, exact output identity and length, scratch cleanup, retained-file refusal, descriptor binding and output rights, and the voice made from a recording, using a stub model; the tools read and write no records. |
| `part.json` | Nothing here is imported by other code. |
| `do-work/generate_speech.py` | The command. Reads the request, runs the provider command, writes any audio returned inline to a file, prints `{"result": ...}`. Exit 0 for a result, 2 for an error. |
| `do-work/local_voice_provider.py` | A provider that needs no account: the voice program already on the computer (`say`, `espeak-ng` or `espeak`, in the order `options.engines` gives), with the voice `options.voice` names, writing a 16-bit WAV. Also the shape a real provider follows. |
| `read-data/speech_records.py` | Pure functions: which of a provider's answers are audio, the `speech-generation.result`, and the errors. |
| `test/generate-speech.test.mjs` | Runs the command on synthetic requests with the local voice provider (using stand-in voice programs) and with providers that fail, are missing, answer with nothing, answer by web address, or read the environment. Skips, saying why, when python3 is missing. |

## How to run it

```
python3 do-work/generate_speech.py --request request.json --out ./speech
```

`request.json`:

```
{ "request_id": "any stable text", "text": "what to say",
  "voice_profile_ref": "the person's own name for the voice (optional)",
  "provider": { "argv": ["program", "--request-json", "{request}", "--output-json", "{output}"],
                "env_names": ["VARIABLE_THE_PROGRAM_READS"], "timeout_seconds": 600 },
  "options": { "voice": "...", "language": "...", "format": "..." }, "requested_at": "when it was asked" }
```

`{request}` and `{output}` in `argv` become the paths of this request's JSON and of the file the provider writes its answer to. The provider sees the request without its `provider` part, and only `PATH`, `HOME`, `LANG` and the variables named in `env_names`, copied from this computer's environment: a key never travels in the request.

The provider's answer is `{"output_artifact_refs": [{"src": "data:audio/wav;base64,...", "media_type": "audio/wav"} | {"url": "..."} | {"path": "..."}], "provider_ref": "...", "language": "...", "format": "audio/wav", "duration_ms": 0, "completed_at": "..."}`. Audio returned as a `data:` address is written to `<folder>/<request_id>-<n>.<extension>` and named by `path`; a `url` or `path` is kept as it is.

## Key Types / Functions

| Name | Signature / Shape | Role |
|------|-------------------|------|
| `speech-generation.result` | `{ request_id, voice_profile_ref, provider_ref, language, format, duration_ms, output_artifact_refs[{path\|url, media_type, byte_length}], src, completed_at }` | What was made. |
| `speech-generation.error` | `{ request_id, voice_profile_ref, code, message, details?, observed_at }` | Why nothing was made. Codes: `speech_generation_empty_text`, `speech_provider_missing`, `speech_provider_not_found`, `speech_provider_timed_out`, `speech_provider_failed`, `speech_provider_answer_unreadable`, `speech_generation_command_output_missing_artifacts`. |
| `result_payload` | `(request, answer) => result \| error` | The answer read as a result, or the error when it holds no audio. |

## Not yet

- The speech program cannot start in a `computer` run yet. It is a Python that has mlx-audio, numpy and soundfile, outside `/bin` and `/usr/bin`, and no capability starts it: trillion-rust `src/runtime/workshop/computer-capabilities.json` `programs` has `ai-command`, `headless-browser` and `record-and-hear`. It needs a program row such as `{"id": "speak-with-a-model", "parameters": {"program": "program", "models": "folder"}, "sandbox": ["(allow process-exec* file-read* (literal \"{program}\"))", "(allow file-read* (subpath \"{program_folder}\"))", "(allow file-read* (subpath \"{models}\"))", "(allow iokit-open (iokit-user-client-class \"AGXDeviceUserClient\"))", "(allow mach-lookup (global-name \"com.apple.MTLCompilerService\"))"]}`: the program, the environment it lives in, the downloaded models folder (read-only; the models are fetched once beforehand) and the Apple GPU through Metal. The exact Metal rules are unmeasured. Until then the rows declare no capability, and `tool:voices` lists, chooses and removes voices while `say` and `make` answer the program's refusal.
- Each run starts the model fresh: the product repo kept one resident speaker per computer on a socket under the person's home, which a run's own folder cannot hold past the run.
- No sound is played: the sound is a file in the person's files, so no audio output device is needed.
- The Mac app's road (say a notice into a local file, and tell the person's AI work once when a notice could never be said) stays with the product repo's Mac app.

## Overlap with other Workshop tools

`tools/media-composition` has `tts-narrate.mjs`, which narrates one line into a 48 kHz stereo WAV for a video's audio lane with `say` or `espeak-ng`. This tool is the general one: any provider the person names (including hosted voice services), the person's own voice name carried through, and a kept result or an honest error. The local voice provider here is the no-account provider of this tool's contract; it does not mix or resample.

## Dependencies

**Depends on:** Python 3.10+ (standard library only) and the person's provider command; for the computer rows, `tools/workflows/do-work/run-a-function.mjs` and the person's own rows handed in as input; and a Python with mlx-audio, numpy, soundfile and mlx-whisper on an Apple silicon Mac. Nothing is sent anywhere by this script; what the provider command sends is the person's choice.

**Depended on by:** `what-this-tool-does-and-how-to-run-it.json` (`tool:generate-speech`, `tool:say-with-a-voice-model`, `tool:voices`).
