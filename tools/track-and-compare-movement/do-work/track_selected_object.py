"""Local point-prompted SAM2 video masks. Frames never leave this process.

The caller owns process lifetime, output directory, and final adoption. Model
weights must already exist locally; inference never downloads or calls an API.
"""
import argparse
import json
import math
import os
from pathlib import Path
import subprocess
import sys
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG, identity_of_file_bytes, record_made_from  # noqa: E402

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['HF_HUB_DISABLE_IMPLICIT_TOKEN'] = '1'

def run():
    parser = argparse.ArgumentParser()
    parser.add_argument('--video', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--start', type=float, required=True)
    parser.add_argument('--end', type=float, required=True)
    parser.add_argument('--time', type=float, required=True)
    parser.add_argument('--points', required=True)
    parser.add_argument('--fps', type=float, default=12)
    parser.add_argument('--model', required=True)
    parser.add_argument('--device', default='mps')
    args = parser.parse_args()
    points = json.loads(args.points)
    if not (0 <= args.start <= args.time < args.end and args.end-args.start <= 30 and 1 <= args.fps <= 30):
        raise ValueError('Choose a mask range up to 30 seconds containing the selected frame.')
    if not isinstance(points, list) or not 1 <= len(points) <= 32 or not any(p.get('include') is True for p in points):
        raise ValueError('Select at least one point inside the object.')
    for point in points:
        if not all(isinstance(point.get(k), (int, float)) and math.isfinite(point[k]) and 0 <= point[k] <= 1 for k in ['x','y']) or not isinstance(point.get('include'), bool):
            raise ValueError('Choose points inside the picture.')
    root = Path(args.output)
    if root.exists():
        raise ValueError('The output folder must be new: choose a folder that does not exist yet.')
    source_identity = identity_of_file_bytes(args.video)
    root.mkdir(parents=True)
    frames_dir, masks_dir, previews_dir = [root/name for name in ['source-frames','masks','preview']]
    for folder in [frames_dir, masks_dir, previews_dir]:
        folder.mkdir()
    source_frame_range = extract_frames(args.video, frames_dir, args.start, args.end, args.fps)
    files = sorted(frames_dir.glob('*.png'))
    if (not files or len(files) > 901
            or source_frame_range is not None and len(files) != source_frame_range[1] - source_frame_range[0]):
        raise ValueError('The selected video range could not be decoded on the requested frame grid.')
    import torch
    import numpy as np
    from PIL import Image
    from transformers import Sam2VideoModel, Sam2VideoProcessor
    frames = [Image.open(file).convert('RGB') for file in files]
    width, height = frames[0].size
    selected = min(len(frames)-1, max(0, round((args.time-args.start)*args.fps)))
    processor = Sam2VideoProcessor.from_pretrained(args.model, local_files_only=True)
    model = Sam2VideoModel.from_pretrained(args.model, local_files_only=True).to(args.device).eval()
    session = processor.init_video_session(video=frames,inference_device=args.device,dtype=torch.float32)
    processor.add_inputs_to_inference_session(inference_session=session,frame_idx=selected,obj_ids=1,input_points=[[[[p['x']*width,p['y']*height] for p in points]]],input_labels=[[[int(p['include']) for p in points]]],original_size=(height,width))
    counts = {}
    with torch.inference_mode():
        model(inference_session=session,frame_idx=selected)
        for reverse in [False, True]:
            for result in model.propagate_in_video_iterator(session,start_frame_idx=selected,reverse=reverse):
                mask=processor.post_process_masks([result.pred_masks],original_sizes=[[height,width]],binarize=True)[0][0,0].cpu().numpy().astype('uint8')*255
                index = int(result.frame_idx)
                Image.fromarray(mask).save(masks_dir/f'{index:05d}.png')
                rgba=np.full((height,width,4),255,dtype='uint8');rgba[:,:,3]=mask
                Image.fromarray(rgba).save(previews_dir/f'{index:05d}.png')
                counts[index]=int((mask>0).sum())
    if len(counts) != len(frames) or not counts.get(selected):
        raise ValueError('No object was found at the selected points. Choose another point or add a point inside the object.')
    subprocess.run([FFMPEG,'-v','error','-framerate',str(args.fps),'-i',str(masks_dir/'%05d.png'),'-c:v','ffv1','-pix_fmt','gray',str(root/'mask.mkv')],check=True)
    result={'start':args.start,'end':args.end,'fps':args.fps,'frames':len(frames),'width':width,'height':height,'selected_frame':selected,'pixels':[counts[i] for i in range(len(frames))],'model':args.model}
    if source_frame_range is not None:
        result['source_frame_range'] = source_frame_range
    bind_result_to_bytes(result, args.video, root/'mask.mkv', source_identity)
    (root/'result.json').write_text(json.dumps(result))
    record_made_from(root/'result.json', tool='tool:track-a-selected-object-in-a-video',
                     recipe='tool:track-a-selected-object-in-a-video',
                     inputs=[{'identity': source_identity, 'path': args.video},
                             {'identity': result['mask_identity'], 'path': str(root/'mask.mkv')}])
    forget_extracted_frames(frames_dir, files)
    print(json.dumps({"result": result}))


def extract_frames(video, frames_dir, start, end, fps):
    """Select decoded source indices when the requested rate and boundaries match the source.

    Input -ss follows the container clock, which can begin with earlier audio. It cannot bind a privacy mask to
    zero-based decoded video frames. Generic resampled tracking retains its existing path and makes no such claim.
    The consumer independently checks the complete decoded source grid; average-rate metadata alone is not that proof.
    """
    source_frame_range = exact_source_frame_range(video, start, end, fps)
    scale = 'scale=720:720:force_original_aspect_ratio=decrease'
    if source_frame_range is not None:
        first, stop = source_frame_range
        command = [FFMPEG, '-v', 'error', '-i', str(video), '-map', '0:v:0',
                   '-vf', f"select='between(n,{first},{stop - 1})',{scale}", '-vsync', '0',
                   '-frames:v', str(stop - first)]
    else:
        command = [FFMPEG, '-v', 'error', '-ss', str(start), '-i', str(video), '-map', '0:v:0',
                   '-t', str(end - start), '-vf', f'fps={fps},{scale}']
    subprocess.run(command + ['-start_number', '0', str(frames_dir / '%05d.png')], check=True)
    return source_frame_range


def exact_source_frame_range(video, start, end, fps):
    """Return the half-open decoded frame range, or None for the existing resampling path."""
    answer = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0',
                             '-show_entries', 'stream=avg_frame_rate', '-of', 'json', str(video)],
                            check=True, capture_output=True, text=True, timeout=30)
    try:
        stream, = json.loads(answer.stdout)['streams']
        numerator, denominator = map(int, stream['avg_frame_rate'].split('/'))
        source_fps = numerator / denominator
    except (KeyError, TypeError, ValueError, ZeroDivisionError):
        return None
    if not math.isfinite(source_fps) or source_fps <= 0 or not math.isclose(source_fps, fps, rel_tol=1e-6):
        return None
    first, stop = round(start * source_fps), round(end * source_fps)
    tolerance = min(.001, .1 / source_fps)
    if (not 0 <= first < stop or abs(start - first / source_fps) > tolerance
            or abs(end - stop / source_fps) > tolerance):
        return None
    return [first, stop]


def bind_result_to_bytes(result, video, mask, source_identity):
    """Keep the existing result shape, adding the canonical identities a mask consumer can check.

    The source must still be the exact bytes read before frame extraction. A legacy result without these fields is not
    sufficient evidence for a privacy mask; the consumer must ask the existing tracker to regenerate it.
    """
    if identity_of_file_bytes(video) != source_identity:
        raise ValueError('The source video changed while it was tracked. Track the unchanged source again.')
    result.update(source_identity=source_identity, mask_identity=identity_of_file_bytes(mask))
    return result


def forget_extracted_frames(frames_dir, files):
    """Remove the disposable frames this invocation extracted, each with the made-from record that made_from.FFMPEG wrote
    beside it (<frame>.made-from.json), then their folder. Any other file in the folder is left and stops the removal."""
    for file in files:
        file.unlink()
        Path(str(file) + '.made-from.json').unlink(missing_ok=True)
    frames_dir.rmdir()

def main():
    try:
        run()
    except (ValueError, subprocess.CalledProcessError) as error:
        print(json.dumps({'error': str(error)}))
        raise SystemExit(2)


if __name__ == '__main__':
    main()
