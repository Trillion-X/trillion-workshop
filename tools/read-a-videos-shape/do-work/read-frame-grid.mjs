// Node callers use the existing decoded-frame owner, including its refusal of variable or incomplete clocks.
// The Python companion and this package's do-work files must be declared by each packaged caller.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const FRAME_GRID_OWNER = fileURLToPath(new URL('./read_videos_shape.py', import.meta.url));
// The existing person-mask and append-clip consumers use this bound; the owner requires less than half a frame.
export const FRAME_GRID_TOLERANCE_S = 0.001;

/** Read the complete existing source grid. This adapter contains no frame-rate or timestamp calculation. */
export function readFrameGrid(file, { toleranceSeconds = FRAME_GRID_TOLERANCE_S } = {}) {
  const program = "import json,runpy,sys\nowner=runpy.run_path(sys.argv[1])\nprint(json.dumps(owner['probe_frame_grid'](sys.argv[2],float(sys.argv[3]))))\n";
  // Row tests hand the verified profile interpreter explicitly; production keeps its declared companion.
  const python = process.env.WORKSHOP_TEST_PYTHON ?? 'python3';
  const ran = spawnSync(python, ['-I', '-c', program, FRAME_GRID_OWNER, file, String(toleranceSeconds)],
    { encoding: 'utf8', timeout: 125_000, maxBuffer: 16 * 1024 * 1024 });
  if (ran.status !== 0 || ran.error)
    throw new Error(`The existing decoded-frame reader could not verify the source: ${(ran.stderr || ran.error?.message || ran.stdout || '').trim().slice(-500)}`);
  try { return JSON.parse(ran.stdout); }
  catch { throw new Error('The existing decoded-frame reader returned no usable JSON.'); }
}
