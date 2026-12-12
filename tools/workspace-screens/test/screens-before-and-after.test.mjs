// What comes before and after a screen is the sidebar's own order (open-screen.ts screensBeforeAndAfter reads it so): the
// lists the sidebar draws (sidebar-lists.ts sidebarListsShown), walked at any depth (organize-the-sidebar
// leaf-before-and-after). The rows and lists here are the shape a members page answers (a Courses list holding one list per
// course, each lesson a row naming its course's list); nothing here names a real course.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sidebarListsShown } from '../../organize-the-sidebar/show/workspace/sidebar-lists.ts';
import { leafBeforeAndAfter } from '../../organize-the-sidebar/read-data/leaf-before-and-after.mjs';

const lesson = (course, n) => ({ id: `lesson:${course}:${n}`, label: `${course} lesson ${n}`, sidebar_collection: `course-list:${course}` });
const rows = [{ id: 'home', label: 'Home', sidebar_collection: 'start' }, lesson('first', 1), lesson('first', 2), lesson('second', 1), lesson('second', 2), { id: 'posts', label: 'Posts', sidebar_collection: 'community' }];
const data = {
  sidebar_content_host_by_section_id: {},
  sidebar_collections: [
    { id: 'start', name: 'Start' },
    { id: 'courses', name: 'Courses', collections: [{ id: 'course-list:first', name: 'First' }, { id: 'course-list:second', name: 'Second' }] },
    { id: 'community', name: 'Community' },
  ],
};
const around = id => {
  const lists = sidebarListsShown(rows, data, 'sidebar');
  const found = leafBeforeAndAfter(lists, id, { childrenOf: node => ('items' in node ? [...node.items, ...node.collections] : undefined), idOf: node => node.id });
  return [found.before?.id ?? null, found.after?.id ?? null];
};

test('after the last lesson of a course comes the first lesson of the next course, and Previous mirrors it', () => {
  assert.deepEqual(around('lesson:first:2'), ['lesson:first:1', 'lesson:second:1']);
  assert.deepEqual(around('lesson:second:1'), ['lesson:first:2', 'lesson:second:2']);
});

test('the walk stays in the Courses list: the first lesson has no Previous and the last has no Next', () => {
  assert.deepEqual(around('lesson:first:1'), [null, 'lesson:first:2']);
  assert.deepEqual(around('lesson:second:2'), ['lesson:second:1', null]);
  assert.deepEqual(around('home'), [null, null]);
});
