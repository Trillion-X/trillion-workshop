# animate-a-character-from-a-reference-video

Replaces the person in a video with a character from a picture (for example a plain grey mannequin), moving exactly as the person moved, frame for frame. A pose-driven video model runs on the person's own computer (default Wan 2.1 VACE 1.3B through diffusers on Apple silicon's GPU), so nothing is paid and nothing is sent away. Everything outside the person's region keeps the source's own pixels, and the output always has one frame per source frame at the source's size and frame rate.

## Files

| File | Purpose |
|------|---------|
| `what-this-tool-does-and-how-to-run-it.json` | The Workshop row `tool:animate-a-character-from-a-reference-video`: `on-your-computer`, how to set it up and run it. |
| `part.json` | Nothing here is imported by other code. |
| `do-work/animate_a_character.py` | The command. Reads the request, draws the pose inside the person's region, runs the model in segments, puts the made region back into each source frame, encodes at the source's rate and checks the frame count. |
| `do-work/make_a_mannequin_picture.py` | Draws a plain grey mannequin on white, with no model: the default reference picture. |
| `do-work/tool_python.py` | Runs a do-work script in the tool's own environment, never the system Python. |
| `do-work/set_up_the_environment.sh`, `do-work/requirements.txt` | Make that environment with uv and fetch the weights with `hf download` (the weights may live on an external disk). |
| `test/test_animate_a_character.py` | The model-free pieces: every frame made exactly once in 4k+1 segments, crop on the model's grid inside the frame, COCO-17 to OpenPose drawing, the person's region. |

## How to run it

```
sh do-work/set_up_the_environment.sh ENV_FOLDER WEIGHTS_FOLDER          # once; 19 GB of weights
python3 -I do-work/tool_python.py make_a_mannequin_picture.py --out mannequin.png
python3 -I do-work/tool_python.py animate_a_character.py --request request.json
```

`request.json`: `source_video`, `pose_track` (pose.keypoints.v1 of that exact video, from tool:read-peoples-poses-from-a-video), optional `track_id`, optional `person_masks` (a folder of `person-00000.png`..., as tool:measure-graphics-on-the-person `analyze` writes), `reference_image`, `model_dir`, `work`, `out`, and `settings` (see the script's docstring for each and its default).

Afterwards, measure the output's pose with the same pose model and check it with tool:check-a-videos-pose-at-the-same-time; a picture that looks right is not evidence that the movement is the same.

## Measured on an M5 Max (128 GB), Dec 8 2026

21 frames at 384x608 with 12 steps took 75 s.

Wan 2.1 VACE 1.3B, bf16 transformer, fp32 VAE, device `mps`: loading from an external SSD about 80 to 110 s; peak memory about 30 to 34 GB. The 96-frame forehand (1080x1920, 24000/1001): one 81-frame segment plus a 25-frame one took 753 s + 183 s, but the 81-frame segment drew the pose skeleton itself instead of a body. Six 21-frame segments (follow crop 755x1118, model grid 400x592, 25 steps) took about 145 s each, 15 min in all. Carrying made frames into the next segment made later segments drift into a dark figure with skeleton lines, so segments are made fresh by default (`carry_made_frames: false`, one seed). That run gave a plain mannequin in every sampled frame, but the pose model read it as a person in only 71 of 96 frames, with median joint errors of 1 to 8% of frame height, so it failed the same-time pose check (limit 2%).
