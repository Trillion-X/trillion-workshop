import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { matchShots, measureVersion, offsetCube } from '../do-work/match-shots.mjs';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';

const conversion = {
  input: { transfer: 's-log3', gamut: 's-gamut3.cine' },
  output: { transfer: 'display', gamut: 'bt709' },
};

test('a declared look owns its camera conversion and stale double-decode fits are ignored', { timeout: 120000 }, async () => {
  const folder = tempFolder('declared-conversion-');
  const source = join(folder, 'source.mov');
  execFileSync('ffmpeg', ['-nostdin','-v','error','-threads','1','-f','lavfi','-i',
    'testsrc2=size=64x36:rate=6:duration=1,eq=contrast=0.38:brightness=-0.05:saturation=0.1',
    '-c:v','ffv1', source]);
  const lut = join(folder, 'conversion.cube');
  writeFileSync(lut, offsetCube([0,0,0], 'test camera decode', 17,
    {transfer:'s-log3',gamut:'s-gamut3.cine',range:'tv',stops:0}));
  const shot = {id:'one',kind:'clip',source,in:0,out:0.8,matrix:'bt709',bits:8,
    transfer: 's-log3', gamut:'s-gamut3.cine', grade:`lut3d=file=${lut}`,
    grade_encoding: conversion, shot_match:{group:'a',key:'window',before_key:'fit'}};
  const edl = (s) => ({encode:{width:64,height:36,fps:6},spine:{segments:[s]}});
  const rules = {samples:1,at_once:1,target:{median_L:52,std_L:20,chroma:15},
    known_before:{'fit@0.250':{v:measureVersion,offsets:[0,0,0],
      decode:{transfer:'s-log3',stops:-1.5},decoded:{transfer:'s-log3'},spans:{}}}};
  const made = await matchShots(edl(shot), join(folder, 'match'), rules);
  const move = made.moves.one;
  assert.deepEqual(move.look_conversion, conversion);
  assert.ok(move.before_look, 'the retained window was fitted');
  assert.equal(move.before_look.decoded, null);
  assert.equal(move.before_look.kept, undefined, 'the stale fit is ineligible');
  assert.match(made.spine.segments[0].grade, /lut3d=file=.*conversion\.cube/);
  assert.equal(made.spine.segments[0].grade.split(lut).length,2,'calls the supplied conversion once');
  assert.equal(made.spine.segments[0].transfer, 's-log3');
  assert.equal(made.spine.segments[0].gamut, 's-gamut3.cine');

  const warm = await matchShots(edl(shot), join(folder, 'warm'), {...rules, known_before:made.measured_before});
  assert.equal(warm.moves.one.before_look.kept,true);
  assert.equal(warm.moves.one.before_look.decoded,null);

  const missing = { ...shot, source: '/must-not-open.mp4' };
  await assert.rejects(matchShots(edl({...missing, transfer:'display'}), folder, rules),
    /look requires input transfer s-log3, but the recording is display/);
  await assert.rejects(matchShots(edl({...missing, gamut:'s-gamut3'}), folder, rules),
    /look requires input gamut s-gamut3.cine, but the recording is s-gamut3/);
  await assert.rejects(matchShots(edl({...missing, grade_encoding:{input:conversion.input}}), folder, rules),
    /requires a grade, its input transfer, and Rec.709 display output/);
});
