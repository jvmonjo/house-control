import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Every colour field gets the native picker (wheel) beside the hex text,
// synced both ways: the furniture colour in the editor and the light
// colour in the panel (which already had the pad and swatches).
test('editor furniture colour has a native picker synced with the hex', async () => {
  const src = await readFile(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  assert.match(src, /function colorField\(label, item, key = 'color'/);
  assert.match(src, /colorField\(t\('Floor colour \(hex, optional\)'\), item, 'floorColor'/);
  assert.match(src, /h\('input\.color-picker', \{ type: 'color'/);
  assert.match(src, /picker\.addEventListener\('input', \(\) => apply\(normHex\(picker\.value\)\)\)/);
  assert.match(src, /colorField\(t\('Colour \(hex, optional\)'\), item\)/);
  // No colour field left as bare hex text.
  assert.doesNotMatch(src, /bind\(t\('Colour \(hex, optional\)'\), text\(\)/);
});

test('dragging the editor picker does not rebuild the inspector under it', async () => {
  const src = await readFile(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  // Regression: apply() used touch({}), whose default redraws the inspector,
  // removing the picker element at the first input event; iOS then closed
  // the native wheel before the pointer could be dragged.
  const field = src.slice(src.indexOf('function colorField'), src.indexOf('const row ='));
  assert.match(field, /touch\(\{ inspector: false \}\)/);
  assert.doesNotMatch(field, /touch\(\{\}\)/);
  // And sync() must not write the echoed value back into the open picker.
  assert.match(field, /document\.activeElement !== picker && picker\.value !==/);
});

test('panel light colour has a native picker synced with the state', async () => {
  const src = await readFile(new URL('../../web/src/ui/panel.js', import.meta.url), 'utf8');
  assert.match(src, /h\('input\.color-picker', \{ type: 'color'/);
  assert.match(src, /oninput: \(e\) => set\(\{ on: true, color: e\.target\.value \}\)/);
  // The state echo must not write back into the picker while its wheel is
  // open, or iOS dismisses it mid-drag.
  assert.match(src, /document\.activeElement !== picker && picker\.value !== l\.color\) picker\.value = l\.color;/);
});
