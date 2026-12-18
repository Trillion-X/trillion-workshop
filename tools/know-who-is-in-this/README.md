# tools/know-who-is-in-this/

Tells who is in a recording or a picture, from voices and faces the person enrolled with consent: enrol a voice or face, name who said each stretch of a recording, and find and name the faces in a picture or video. It measures with one model for each job, chosen by measurement (see Models); it holds no second voice or face model. A recording alone is heard through `tools/audio-transcription`'s existing Whisper chooser; an existing timed transcript can be supplied instead. Nothing is named unless the person enrolled and agreed.

## Files

| File | Purpose |
|------|---------|
| `read-data/who_is_in.py` | Pure, standard library only: the consent check, the print record, who a voice or face is (named only when one enrolled person is clearly the closest, else every person it could be, else nobody), naming the voices of a recording with unknown voices that keep their number through a listening, joining stretches into turns, naming faces. |
| `do-work/measure.py` | Voice vectors (wespeaker ResNet34, 256 numbers, through pyannote.audio) and face prints (`arcface.py`, 512 numbers). For a recording without a transcript, decodes a bounded temporary WAV and calls audio-transcription's existing `whisper_here.py`; removes that WAV on success or failure. |
| `do-work/arcface.py` | SCRFD finds faces, ArcFace w600k_r50 (insightface's buffalo_l pack, folder `BUFFALO_L`) makes the print. |
| `do-work/keyframes.py` | One keyframe of an H.264 MP4 or MOV read by its own byte range (the moov index first): about 2-4 MB a 4K frame, where `ffmpeg -ss` over the stream read about 37 MB. H.265 files answer None and are seeked with ffmpeg (about 6-9 MB a 1080p frame). |
| `do-work/who-in-recording.py` | Who is in one recording of Files, by byte ranges only over the shared files-stream: speaker turns named by voice, faces named per keyframe, unknown voices and faces keeping a stable number (`voice-N`, `face-N`) in the private prints folder. Never answers a print's numbers. A low score is not guessed: it answers Unsure with the people it could be. |
| `do-work/backfill-who-is-in-this.py` | Runs the above over every already transcribed recording, two at a time, pausing above a connection count, resumable, within a byte budget, keeping `facts.who_is_in_this` on each recording's row and each stretch's speaker. Table names come only from its request (the owner's `where_each_kind_lives` rows). |
| `do-work/enrol-a-print.py` | `tool:enrol-a-voice-or-face`. Refuses without consent words or a known kind before it measures anything. |
| `do-work/capture-an-enrolment-sample.py` | `tool:capture-an-enrolment-sample`. Captures one voice clip (microphone, 3-60 s, 16 kHz mono WAV) or one face still (camera) live with ffmpeg through AVFoundation, enrols it through `enrol-a-print.py`, and removes the captured file whatever the answer. Refuses without consent words, a name, a bounded length or an out folder before anything is captured. Tests: `test/test_capture_enrolment_sample.py`. |
| `do-work/who-is-in-this.py` | `tool:who-is-in-this`. A recording and optional timed transcript in, who said each turn out, plus the listening's listening-voices record. Explicit invalid transcripts refuse before model loading; empty hearing creates no voice or record. |
| `do-work/find-faces.py` | `tool:find-faces`. Faces of a picture or video with their place and who they are. Changes no file. |
| `what-this-tool-does-and-how-to-run-it.json` | Three `container` rows, the retained native `tool:enroll-someone` contract, and  The recording row declares the existing generic file input screen. |
| `read-data/appearances.json` | DATA: the list `appearances` (Where people appeared: its fields, title and two views), the statuses, the words of a row's title and the print kinds a named person is checked against. Nothing in it names a person. |
| `read-data/appearances.mjs` | Pure: the answers of `tool:who-is-in-this` (`heard`) and `tool:find-faces` (`seen`) as list rows. A named turn or face joins its person's id, the seconds, the words said and the place; an unsure stretch keeps the people it could be, an unknown voice its number; a face nobody enrolled is not kept; sightings of one person no further apart than one and a half spacings are one stretch. |
| `do-work/keep-who-appeared.mjs` | `tool:keep-who-appeared`. Reads and keeps nothing: checks every named person's consent words (handed in as `consents`, never the print numbers; else refuses), answers the rows (`rows`), the rows a changed answer supersedes (`superseded_rows`, from `earlier`) and the list definition (`list`), for the person's AI to keep. |
| `workflow:keep-who-appeared-in-a-recording` | `workflow:keep-who-appeared-in-a-recording`: hear, see, keep, read back, one tool per step. |
| `test/test_who_is_in.py` | The pure readers on made-up voices and faces (each "person" is one axis of the vector space plus noise). |
| `test/test_recording_composition.py` | Real recording composition and shared speech adapter with explicit model stand-ins: exact words/timing, consent-based naming, input refusal, bounded WAV and cleanup, empty hearing and provider failure. No inference model or weights are loaded. |
| `test/appearances.test.mjs` | The rows on made-up people: a named stretch linked to person, recording, seconds and place; unsure and unknown voices keeping their label; the same answer twice is the same rows; a changed answer supersedes and deletes none; a print taken out refuses the keep; 400 rows in batches; the rows read back by person, recording and words. |
| `test/know-who-is-in-this.test.mjs` | Runs them, checks the consent refusal and that every row naming a print kind says `stays_on_this_device: true`. |
| `part.json` | Nothing here is imported by other code. |

## How it works

- A print is one record per person and kind (`voice-print`, `face-print`): the name, `me`, the sample vectors and the consent words with the day they were said. Enrolling the same name again adds samples and consent words; nothing is replaced.
- Prints and the `listening-voices` record (the unknown voices heard in one listening, with their numbers) are kinds that are `stays_on_this_device: true`. They are never shared, exported, synced or sent to a model off the device. Tool descriptions say so; the engine enforces it once the kind flag is wired (see Not yet).
- Unknown voices are `voice-1`, `voice-2` and so on, the same for the same voice across every recording of one `listening`. Two unknown voices that grow alike become one and list both labels, so what was kept under either label can be named together later.
- A voice heard in a listening can be enrolled (`heard_voice`): every label it was heard under is returned in `heard_as`, so the caller names what was already kept under each.
- Stretches of one voice in a recording are judged together, a stretch too short to measure takes its neighbour's voice, and turns of one voice a couple of seconds apart are joined.
- Omitting `segments` asks the shared Whisper chooser to hear the recording, bounded by `max_seconds` (30–3600). It uses the provider and default model selected by that owner. Inference runs on the computer; the provider may fetch public weights, so the row declares network access. Missing engines or models remain errors. Generated blank stretches are ignored, matching the original listening composition; no default speech or speaker is invented. Explicit transcripts bypass hearing and keep their words and timing.

## Where people appeared

`list:appearances` (row type `appearance`) is the web that links people to recordings. One row is one stretch of one recording: `subject` and `person` (the print's person id; `person_row` is that person's own row in their lists when the run was given it), `how` (voice heard or face seen), `recording`, `start` and `end` seconds, `words` said, `place` and `place_name` (where it was recorded, given, never guessed), `recorded_on`, and `status`: `named`, `possible` (with `could_be`), `unknown` (with `heard_as`, the voice's number in its listening) or `superseded`. A row holds no print numbers, so it is not a `stays_on_this_device` kind; the prints it relies on still are. Each row's title is a sentence with the name, the recording and the time, so the person's own search finds a person by name, by recording, by place or by a word they said. The row id is made from the recording, how it was known, its start and who it is: the same answer kept again is the same row, and a voice enrolled later names its stretches as new rows beside the superseded unknown ones.

`workflow:keep-who-appeared-in-a-recording` is how it is filled: `tool:who-is-in-this` and `tool:find-faces` (which change no file) answer, `tool:keep-who-appeared` answers the rows to keep, and `workflow:find-where-someone-appeared` reads it back (the person's own store; its row was deleted, see `workflow:find-where-someone-appeared`).

## Models (chosen by measurement, Dec 3 2026)

One model for each job, so a print has one source. Voice: wespeaker ResNet34 against CAM++ (3D-Speaker), on 18 speaker voices from 17 real phone clips (9 of the owner, 9 of others, split by a wespeaker reference voice, so the margin favours wespeaker a little): same-person cosine 0.83 mean, 0.70 lowest, other people 0.50 highest for wespeaker (d' 6.4); 0.83, 0.74 and 0.59 for CAM++ (d' 5.4). The order held on two solo clips (0.85 against 0.82). Face: ArcFace against SFace on 78 faces from the same clips and 93 consented photos: ArcFace's lowest same-person score 0.23 against 0.24 highest for others (faces under 40 px), SFace's lowest -0.01 against 0.45; on the 93 photos ArcFace separated the owner (lowest 0.50) from every other cluster (highest 0.14). The wider tool image of CAM++, YuNet and SFace (tools/media-composition) is still the blurring tool's own; this tool does not use it.

## Where prints live

Prints live only in ~/.local/share/people-prints (folder 0700, files 0600) on the computer that made them, and never leave it. A request may name another private folder with prints_dir; without it that folder is used. The person rows in the owner database (kind person) hold the name, consent words and source clips, never the numbers, and point to the computer and folder.

## Turned faces are nobody

A face turned down, up or away is named nobody: `who_is_in.facing` reads the five landmarks (eye-to-mouth height 0.85-1.6 eye widths, nose 0.40-0.60 of the way down, nose off-centre at most 0.5 eye widths; `face_height_between`, `nose_between`, `turned_at_most` in `FACE_RULES`). Such a face is answered `Someone (turned away)` with `turned: true`, takes no `face-N` number, and is never compared with a print. Measured on 4 s keyframes of one phone clip and a second clip: the owner's facing faces passed, and the other man's head-down and side-on frames were refused, so a wrong name from a bad angle cannot happen; some good faces at the edge are lost as unknown, by design.

## Calibration

The thresholds are inputs (`rules`), with starting values in `read-data/who_is_in.py` (`VOICE_RULES`, `FACE_RULES`): a voice counts as a person from 0.62 cosine, a face from 0.45, the best must lead the next person by 0.05, and a possibility is listed from 0.52 (voices) or 0.30 (faces); a face under 28 px in a 1920 px picture is not named. They were set from measurements (see Models) and should be checked again on each new person:  enrol each person from a few consented clips, run `tool:who-is-in-this` on held-out clips of each of them and of strangers, and set the thresholds where wrong names stop. Tests here use made-up vectors only; no real person's voice or face is in this repository.

## Not yet

- Nothing recognises a place or an object in a picture or recording. A place is linked to a person's rows only when the run is given the place (`place`); no place row is guessed from a file.
- Taking a print out stops new rows from naming that person (the keep refuses) but does not mark the rows already kept; those are the person's to remove.
- The recipe has no wake: a new recording does not start it until a wake row is declared and switched on.
- Proof on a real recording needs the engine install that carries python, its wheels and the face models; the tests here use made-up answers and a fake door.
- The `stays_on_this_device` flag is words in the tool descriptions until the engine's record model carries it on the kind and every share, export and sync road refuses a record of that kind.
- A running listening's moments and turns, and sending heard turns as records, are a separate tool (a program started for the length of a listening). Enrolment capture of one sample is `tool:capture-an-enrolment-sample`; it keeps no sound.
- Naming a voice from the call app's own screen needs an Accessibility grant the engine does not yet have.
- The model files and Python modules are those of `tools/media-composition`'s container image; the tests that need them cannot run without that image.
- The transcription source mount does not install a Whisper backend or prove model availability. Composition tests use declared stand-ins and the verified `WORKSHOP_TEST_PYTHON` environment; a real file-only model run remains unproved here.

## Dependencies

**Depends on:** `tools/workflows` (`do-work/run-a-function.mjs`, for `tool:keep-who-appeared`; the people list and the where-someone-appeared read are now `workflow:list-the-people-my-prints-can-name` and `workflow:find-where-someone-appeared`, run by the person's AI against their own store), `tools/media-composition` (`do-work/find-recurring-voices.py`, `do-work/blur-faces-not-agreed.py`, the models and Python modules its image holds), `tools/audio-transcription` (`do-work/whisper_here.py`, an installed supported backend and its model weights for hearing); Python 3.10 or later for the pure readers and tests, and Node for the test runner.

**Depended on by:** nothing is imported from here. `tool:who-is-in-this` is the tool the workflow recipes `find-moments-in-a-recording`, `hold-us-to-it` and `keep-who-appeared-in-a-recording` name for who was heard.
