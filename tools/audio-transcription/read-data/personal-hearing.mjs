// The existing record-and-hear capability owns permission to a person's speech programs and model folder.
// This only binds the request to that explicit target; the engine rechecks owner, real paths and its OS boundary.
import path from 'node:path';
import { realpathSync } from 'node:fs';

const inside = (folder, file) => {
  const relative = path.relative(path.resolve(folder), path.resolve(file));
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

export function personalHearingInput(input) {
  const target = input?.computer?.['start-a-program'];
  if (!target || Array.isArray(target) || target.program_kind !== 'record-and-hear'
    || ['program', 'whisper', 'models'].some(name => typeof target[name] !== 'string' || !path.isAbsolute(target[name]))) {
    throw new Error('No readable captions were available. Hearing needs the existing record-and-hear target at computer.start-a-program, with its ffmpeg program, whisper program and models folder.');
  }
  if (typeof input.model_path !== 'string' || !path.isAbsolute(input.model_path)) {
    throw new Error('Hearing needs model_path: an absolute model file inside the granted models folder.');
  }
  if (!inside(target.models, input.model_path)) {
    throw new Error('model_path is outside the granted models folder.');
  }
  for (const [field, granted] of [['whisper_cli', target.whisper], ['ffmpeg', target.program]]) {
    if (input[field] !== undefined && path.resolve(input[field]) !== path.resolve(granted)) {
      throw new Error(`${field} does not match the record-and-hear target.`);
    }
  }
  return { ...input, whisper_cli: target.whisper, ffmpeg: target.program };
}

/** Only the admitted personal process can inspect these paths. Keep symlinks inside the actual granted model folder. */
export function personalHearingHere(input) {
  const bound = personalHearingInput(input);
  const models = realpathSync(bound.computer['start-a-program'].models);
  const model = realpathSync(bound.model_path);
  if (!inside(models, model)) throw new Error('model_path resolves outside the granted models folder.');
  return { ...bound, model_path: model };
}
