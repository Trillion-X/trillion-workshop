# talk-to-my-ais-by-voice

Talk to any of your AIs by voice from any device. You say something into your phone, watch, Mac or a web page; the
words go to the AI you named (or the one you talked to last) on any of your computers, and its answer comes back as
sound, spoken in that AI's own voice, for the device to play.

One run is one turn: `tool:say-it-to-my-ai-and-hear-the-answer`.

## How one turn goes

```
device: spoken piece, ended on a pause (its own listener)
   |  sound file
   v
hear     speech-to-text of the OpenAI transcription shape      (your Whisper server, 127.0.0.1:8178)
   |  "Hey Clive, what is the capital of France?"
   v
address  a name said first -> that AI; else the AI talked to last; else the default row; else refused
   |  Clive, "what is the capital of France?"
   v
route    the AI host's own command, from read-data/talk.json routes, filled from the AI's row
         account-chat / account-turn: trillion say-words-to-an-ai-chat (any computer, through your account)
         claude-code-session / codex-session: the host's print-and-resume command (a session on this computer)
   |  "The capital of France is Paris."
   v
speak    speech of the OpenAI speech shape, in the AI row's voice (your voice server, 127.0.0.1:8179,
         which says it with tool:generate-speech in a public.voice row's voice)
   |
   v
sound file kept by its BLAKE3 identity in `output`, plus `next` to pass back as `last`
```

Nothing here copies the hearing, the chat or the speech: each is the existing owner, reached by its own documented
shape, and every address, program and word is DATA in `read-data/talk.json` or the request.

## Talking over a reply (barge-in)

`do-work/barge-in.mjs` plays one reply's raw sound and watches the microphone while it plays. When the person starts
to speak (`barge_in.onset_chunks` loud chunks in a row, each above `barge_in.onset_ratio` times the room's own noise),
it writes no further chunk, closes the speaker and tells the stream still making the reply to stop. One tick is one
chunk (`barge_in.chunk_ms`), and the microphone's chunk is judged before the reply's next chunk is written, so the
reply stops within the chunks the onset itself needs. Every number and the programs that read the microphone and play
the sound are in `read-data/talk.json` under `barge_in`. The reply's own sound is not taken out of the microphone: use
headphones or the device's echo cancelling. Run: `node do-work/barge-in.mjs REQUEST.json` with `{ reply_pcm }`, and
`mic_argv` or `sink_argv` to use another microphone or speaker than the settings name; a recorded clip is a microphone
by giving a program that prints it as raw sound. Test: `node --test test/barge-in.test.mjs`.

## The live loop (listen, answer, play, talk over it)

`talk()` stays one turn that returns the answer as a sound file; it plays nothing. No program in the Workshop,
trillion-apps or trillion-x plays that file (searched on origin/main, Dec 17 2026: the only references are the manifest
entry and the model-route comment), so playback lives in `do-work/live.mjs`: it listens to the microphone, cuts out each
piece the person says (`live.end_quiet_chunks` quiet chunks end it), gives it to `talk()`, plays the answer through
`playUntilSpoken`, and when the person starts speaking over it, stops playback and takes what they are saying as the next
piece (the chunks from `barge_in.preroll_chunks` before the first loud one are kept, so no word is lost). Run:
`node do-work/live.mjs REQUEST.json [--turns N]` with talk()'s request minus `audio`. The assumption that the person hears
the reply on headphones or through echo cancelling is recorded in `read-data/talk.json` `barge_in.assumes`. Test:
`node --test test/live.test.mjs`. Measured on 20 recorded clips (a question, a gap, then an interruption while the reply
plays; speaker `cat`): speech start to playback stopped p50 40.2 ms, p90 40.2 ms; the next piece taken was 3180 ms each time.

## Files

| File | Purpose |
|------|---------|
| `what-this-tool-does-and-how-to-run-it.json` | The tool row: `tool:say-it-to-my-ai-and-hear-the-answer`, `on-your-computer`. |
| `do-work/talk.mjs` | One turn: hear, address, route, speak, each stage timed. Prints `{"result": ...}` or `{"error": ...}`. |
| `read-data/talk.json` | The hearing and speech addresses, the routes (each a host's own command and where its answer is), the call words, the waits and every word said. |
| `kits/say-it-to-my-ai-and-hear-the-answer.json` | How to use it, with the real run of Dec 16 2026 as the worked example. |
| `test/talk.test.mjs` | Who is addressed, the routes, the answer reading, and a whole turn against stand-in hearing and speech services and a stand-in AI program. |
| `do-work/do-on-a-device.mjs`, `read-data/device-actions.json`, `test/do-on-a-device.test.mjs` | The route a device answers by (`do-on-a-device` in `read-data/talk.json`): words in any language to one harmless action on that device, chosen by a local model from the rows of `device-actions.json` for the device kind, checked against the row and run without a shell. No row can order, call, pay or send. Real run Dec 17 2026 8:33 AM CST: spoken Hindi, heard as "calculator खोलो", Calculator opened in the background, answered in Hindi as sound, 4.15 s in all. |
| `ports/talk-to-my-ais-by-voice.json` | The `NO_PRIOR_OWNER` contract for `do-work/talk.mjs`: the searches that found no owner of this job, and why each near folder is a different job. |
| `part.json` | Nothing here is imported by other code. |

## How to run it

```
node tools/talk-to-my-ais-by-voice/do-work/talk.mjs request.json
```

with a request such as

```json
{
  "audio": "piece.wav",
  "output": "answers",
  "ais": [
    { "name": "Clive", "voice": "record:voice:clive", "route": "claude-code-session", "values": { "session": "<session id>" } },
    { "name": "Lewis", "voice": "record:voice:lewis", "route": "account-chat", "route_on": "account-turn",
      "values": { "chat": "claude-code:new", "to": "ai:take-open-work-<computer>" }, "default": true }
  ],
  "last": null
}
```

Play `result.sound`; pass `result.next` as `last` with the next piece.

## Devices

Every device is a thin caller of this one tool, given to its project by `tool:add-a-tool-to-a-project`: it ends a
piece on a pause, gets the file to a computer that runs the tool, and plays the sound it gets back. What the
devices have today: the iPhone app's listener (`ios/App/Recording/PhoneListening.swift` with `listening.json`) records
in the background with the screen off (`UIBackgroundModes` `audio`) but cuts fixed pieces of `piece_seconds` (60) and
keeps those with speech for `tool:hear-for-a-device`; it does not end a piece on a pause, and the app has no sound
playback yet (playing while locked needs an active `AVAudioSession` of category `playback` beside the same background
mode). Freefall's push to talk on the Mac already ends a piece when the person lets go. This tool runs where the
hearing and speech services are reachable (`on-your-computer`); a phone reaches it through a computer that runs it.

## Later: the AI sees and taps the phone

Covered today on a Mac only: `tool:look-at-screen` and `tool:picture-an-app-window` (a picture of the screen),
`tool:look-at-the-screen`, `tool:find-on-the-screen`, `tool:drive-the-screen` and `tool:click-on-this-macs-screen`
(read and operate the screen through the accessibility tree). Missing for a phone: a way to send the phone's screen
(iOS allows only a ReplayKit broadcast extension the person starts) and a way to tap it (iOS lets no app tap another
app; only the person's own Shortcuts, Switch Control, or a computer driving the phone over a cable with
XCUITest/WebDriverAgent can), so tapping the phone is a computer-attached capability, not an app one.
