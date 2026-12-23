import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Regression (2026-12-23): selecting a poly room in the editor threw in
// renderInspector — isComposite was true for poly rooms, so activePart read
// item.rects.length, but a poly room has no rects. select() died before the
// phone sheet rose, so no room card appeared. Parts belong only to merged
// rect rooms.
test('room inspector treats parts as rect-only, never poly', async () => {
  const src = await readFile(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  assert.match(src, /const isParts = !isPoly && Array\.isArray\(item\.rects\) && item\.rects\.length > 1;/);
  assert.match(src, /const activePart = isParts \? clamp\(sel\.part \?\? 0, 0, item\.rects\.length - 1\) : null;/);
  assert.doesNotMatch(src, /isComposite \? clamp\(sel\.part \?\? 0, 0, item\.rects/);
  assert.doesNotMatch(src, /isComposite \? item\.rects\[activePart\]/);
});
