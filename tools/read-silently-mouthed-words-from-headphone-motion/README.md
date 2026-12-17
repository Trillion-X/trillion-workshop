# tools/read-silently-mouthed-words-from-headphone-motion/

Turns words a person mouths with no sound, with AirPods in, into text, from the AirPods' head motion alone. When you mouth a word, your jaw moves your head a little, and the motion sensor AirPods use for spatial audio feels it. The tool learns each person's own words from a few takes of each (and takes of saying nothing), then reads a new take as one of those words, says how sure it is, and only calls a take sure enough to act on when it is well inside what it learned. It knows only the words it was trained on; it is not free dictation.

## Files

| File | Purpose |
|------|---------|
| `do-work/motion-words.mjs` | The recognizer: preprocessing (right bud mirrored into the left frame, 50 Hz grid, zero-phase 1 Hz high pass, resample to L, per-take z-score), dependent multivariate DTW with a Sakoe-Chiba band, the nearest-takes vote with its confidence (vote share x separation against virtual "unknown" and "stillness" takes), leave-one-session-out and leave-one-take-out measuring, coverage at each confidence bar, and the label-shuffle test. |
| `do-work/read-silently-mouthed-words.mjs` | `readSilentlyMouthedWords`, the function of the row `tool:read-silently-mouthed-words-from-headphone-motion`: `do` train, read or measure; takes as the recorder answers them, or sessions in silent-speech's ss-dataset v1 format. |
| `do-work/headphone-motion.swift` | The motion reader: CoreMotion's `CMHeadphoneMotionManager`; a Mac app (`NSApplication`, no Dock icon) started by `open -n -W <bundle> --args ... --out PATH`; `--check`, `--seconds N` or `--until-stdin-closes --stop-file PATH` (ends when that file appears); writes one JSON line to PATH and quits. |
| `do-work/headphone-motion-info.plist` | The reader bundle's Info.plist with its `NSMotionUsageDescription`. |
| `do-work/record-headphone-motion.mjs` | `recordHeadphoneMotion`, the function of the row `tool:record-headphone-motion-on-this-mac`: builds the reader once into an app bundle (kept under the BLAKE3 of its source and Info.plist in the person's cache folder), runs it, and with a model reads the take at once. |
| `do-work/third-party-licences.txt` | The MIT notices of silent-speech and subvox, and which files are adapted from each. |
| `read-data/settings.json` | Every recognizer number as DATA: grid, filter, defaults (L 96, band 0.05, k 3, clip norm, threshold 0.85, mirror), separation, unknown and stillness distances, shuffle counts, coverage bars. |
| `read-data/recording.json` | Take length, waits, the cache folder name and the build programs. |
| `test/read-silently-mouthed-words.test.mjs` | The filter against scipy's numbers; DTW; train on one real session and read the other; a still take is not accepted; a kept model reads the same; measure with the shuffle test; every refusal. |
| `test/record-headphone-motion.test.mjs` | The recorder with a stand-in reader (take, take read at once, refusal, check); the bundle folder identity; a Swift type-check of the real reader. |
| `test/fixtures/real-takes.json` | 24 real silently mouthed takes (AirPods Pro 3, left bud, two sessions, 3 sentences and nothing said) from silent-speech's published recordings. |
| `kits/` | The kits of both rows. |

## How a run goes

1. Record takes on the Mac with `tool:record-headphone-motion-on-this-mac` (`label` set to the words, `session` set to the sitting), 5 to 15 of each word and of saying nothing, ideally over two sittings.
2. `do: "train"` keeps them as a model (JSON the caller keeps; it holds the preprocessed takes, never the raw recordings).
3. `do: "measure"` on the same takes says how well they would be read on a new day and whether the signal is real (p value from label shuffles).
4. Each new take: `tool:record-headphone-motion-on-this-mac` with the model answers the words at once; act only when `accepted` is true.

## Measured

On silent-speech's 582 real takes (AirPods Pro 3, one person, 7 sentences and nothing said, 5 sessions over two days), with the defaults, this code gives the same numbers silent-speech's own analysis gives: leave one session out, left ear 98.1% (468 of 477); trained on left-ear sessions only 97.3% (464 of 477); at the 0.70 bar 345 of 420 sentence takes fire with 0 wrong and 0 of 57 nothing-said takes fire; the right ear on a left-ear model 57.1% (60 of 105). Run time on an M-series Mac: 2.8 s for all 582 leave-one-session-out readings. These are one person's numbers; each person's own `measure` is the number that counts for them.

## Not yet

- A live take on AirPods has not been read by this reader: no AirPods were connected when it was built. Run from a terminal or an agent, the bare reader was ended by macOS (TCC requires the responsible process to carry `NSMotionUsageDescription`), so the reader is built as an app bundle (with `CFBundleExecutable`, `CFBundlePackageType` and `LSUIElement`) and opened with `open -n -W`, which makes it its own responsible process, so macOS charges Motion access to the app and shows its Allow box; an earlier build that started itself again with `execFile` was charged to the caller and read `denied`. Allowing Motion & Fitness for headphone-motion in System Settings > Privacy & Security, and one take with AirPods in, proves it; the row says `needs-a-machine` until then.
- It reads a fixed set of trained words or sentences per person and per ear; another person, or the other ear, needs their own takes.

## Dependencies

**Depends on:** `tools/workflows` (`do-work/run-a-function.mjs`), `tools/content-identity` (BLAKE3 of the reader source); `/usr/bin/swiftc` and `/usr/bin/codesign` (Xcode command line tools) on the Mac.

**Depended on by:** nothing in this repository imports it.
