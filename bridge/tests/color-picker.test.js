import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Every colour field gets the native picker (wheel) beside the hex text,
// synced both ways: the furniture colour in the editor and the light
// colour in the panel (which already had the pad and swatches).
test('editor furniture colour has a native picker synced with the hex', async () => {
  const src = await readFile(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  assert.match(src, /function colorField\(label, item\)/);
  assert.match(src, /h\('input\.color-picker', \{ type: 'color'/);
  assert.match(src, /picker\.addEventListener\('input', \(\) => apply\(normHex\(picker\.value\)\)\)/);
  assert.match(src, /colorField\(t\('Colour \(hex, optional\)'\), item\)/);
  // No colour field left as bare hex text.
  assert.doesNotMatch(src, /bind\(t\('Colour \(hex, optional\)'\), text\(\)/);
});

test('panel light colour has a native picker synced with the state', async () => {
  const src = await readFile(new URL('../../web/src/ui/panel.js', import.meta.url), 'utf8');
  assert.match(src, /h\('input\.color-picker', \{ type: 'color'/);
  assert.match(src, /oninput: \(e\) => set\(\{ on: true, color: e\.target\.value \}\)/);
  assert.match(src, /if \(picker && l\.color\) picker\.value = l\.color;/);
});
