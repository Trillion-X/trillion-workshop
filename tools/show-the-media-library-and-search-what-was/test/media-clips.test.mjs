// What Media hands on from a recording or a moment (web/src/workspace/media-clips.mjs): the clip an edit takes, the editor
// tab, and the hover preview's item. Ported from old trillion src/workspace/media-screen.tsx@48caeaa747 :92-93, :229, :249-257.
import assert from 'node:assert/strict';
import test from 'node:test';
import { clipOf, editable, editTab, previewOf } from '../web/src/workspace/media-clips.mjs';

const recording = { identity: '1f:aa', file: '1f:aa', name: 'serve.mov', title: 'Serve', media_type: 'video/quicktime', duration: 12.5 };
const unknownLength = { ...recording, identity: '1f:bb', duration: null };
const moment = { id: '1f:cc@4', identity: '1f:cc', file: '1f:cc', name: 'talk.mp4', title: 'Talk', media_type: 'video/mp4', duration: 60, start: 4, end: 9 };

test('a recording goes into an edit whole, a moment as its stretch, each from its bytes', () => {
  assert.deepEqual(clipOf(recording, 'blob:one'), { identity: '1f:aa', file: '1f:aa', name: 'serve.mov', in: 0, out: 12.5, duration: 12.5, bytes: 'blob:one', media_type: 'video/quicktime' });
  assert.deepEqual(clipOf(moment, 'blob:two'), { identity: '1f:cc', file: '1f:cc', name: 'talk.mp4', in: 4, out: 9, duration: 60, bytes: 'blob:two', media_type: 'video/mp4' });
});

test('no clip without a known end or without bytes in hand', () => {
  assert.equal(editable(unknownLength), false);
  assert.equal(clipOf(unknownLength, 'blob:x'), null);
  assert.equal(clipOf(recording, ''), null);
  assert.equal(clipOf(recording, null), null);
  assert.equal(editable(moment), true);
});

test('the editor tab is named for its one clip, or counts its clips', () => {
  const one = editTab([recording], [clipOf(recording, 'blob:one')], () => 'edit-1');
  assert.deepEqual(one, { id: 'trillion.media-edit', title: 'Serve', surfaceInput: { editId: 'edit-1', title: 'Serve', clips: [clipOf(recording, 'blob:one')] } });
  const two = editTab([recording, moment], [clipOf(recording, 'a'), clipOf(moment, 'b')], () => 'edit-2');
  assert.equal(two.title, '2 clips');
  assert.equal(two.surfaceInput.clips.length, 2);
});

test('hovering shows the kept picture at once and the recording once its bytes are in hand', () => {
  const open = { id: 'trillion.file', surfaceInput: { id: '1f:aa', at: 0 } };
  assert.deepEqual(previewOf(recording, { picture: 'data:image/jpeg;base64,AA', url: null, type: 'video/quicktime', open }),
    { label: 'Serve', type: 'video/quicktime', poster: 'data:image/jpeg;base64,AA', open });
  assert.deepEqual(previewOf(recording, { picture: 'data:image/jpeg;base64,AA', url: 'blob:one', type: 'video/quicktime', open }),
    { label: 'Serve', type: 'video/quicktime', poster: 'data:image/jpeg;base64,AA', url: 'blob:one', open });
  assert.equal(previewOf(recording, { picture: null, url: null, type: 'video/quicktime', open }), null);
  // A video's kept strip of frames goes with its picture, so the preview scrubs before any bytes are read.
  const frames = { source: 'data:image/jpeg;base64,BB', count: 12, width: 160, height: 90 };
  assert.deepEqual(previewOf(recording, { picture: 'data:image/jpeg;base64,AA', frames, url: null, type: 'video/quicktime', open }),
    { label: 'Serve', type: 'video/quicktime', poster: 'data:image/jpeg;base64,AA', frames, open });
});
