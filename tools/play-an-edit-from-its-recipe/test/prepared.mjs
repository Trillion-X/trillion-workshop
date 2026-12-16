/**
 * file: tools/play-an-edit-from-its-recipe/test/prepared.mjs
 *
 * A preparePreview for a test that hands in only how its flat file is made: the version has no pieces and no sound to play,
 * and finish() is that making. A test of the pieces themselves uses the real preparePreview.
 */
export const prepared = makeFlat => async args => ({
  seconds: 0,
  pieces: [],
  sound: null,
  used: [],
  segment: async () => { throw new Error('This test version has no pieces.'); },
  soundFile: async () => { throw new Error('This test version has no sound.'); },
  finish: () => makeFlat(args),
});
