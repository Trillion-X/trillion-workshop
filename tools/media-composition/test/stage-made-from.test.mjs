// media-composition's ffmpeg stages record what each was made from through content-identity's ffmpeg runner (ffmpeg.mjs),
// and stage reuse reads the same record (moved here from content-identity's made-from test, whose tool owns only the writer).
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readMadeFrom } from '../../content-identity/read-data/made-from.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { reusable, stageBinding } from '../do-work/stage-reuse.mjs';
import { recordOutputs } from '../../content-identity/read-data/ffmpeg.mjs';

const RUN = { WF_RUN: '1796865044-84914933443000-workflow_make-one-piece-edit', WF_ACTOR: 'whoever answers the step' };

test('a stage a tool writes gets its record: the tool, the recipe, every input by identity, the run and actor, these bytes', t => {
  const dir = tempFolder(join(tmpdir(), 'made-from-'));
  const input = join(dir, 'take.mp4'), out = join(dir, 'crop.mp4');
  writeFileSync(input, 'the take');
  const args = ['-i', input, '-vf', 'crop=608:1080:560:0', out];
  const saved = { ...process.env };
  Object.assign(process.env, RUN);
  t.after(() => { for (const key of Object.keys(RUN)) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; });
  const binding = stageBinding(args);
  writeFileSync(out, 'the crop');
  recordOutputs(args, { tool: 'media-composition stage' });
  const record = readMadeFrom(out);
  assert.equal(record.tool, 'media-composition stage');
  assert.equal(record.recipe, binding.identity);
  assert.deepEqual(record.inputs, [{ identity: makeHashCodeHexFromBytes(Buffer.from('the take')), path: input }]);
  assert.deepEqual([record.run, record.made_by], [RUN.WF_RUN, RUN.WF_ACTOR], 'read from the run the tool runs in, typed by nobody');
  assert.deepEqual([record.bytes, record.output], [8, makeHashCodeHexFromBytes(Buffer.from('the crop'))]);
  assert.equal(reusable(out, args), true);
});
