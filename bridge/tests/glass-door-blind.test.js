import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// A glazed door can carry a blind like a window; a solid door cannot.
test('glass door blind is wired through', async () => {
  const config = await readFile(new URL('../../web/src/config.js', import.meta.url), 'utf8');
  assert.match(config, /type === 'door' && o\.glass === true/);
  const house = await readFile(new URL('../../web/src/three/house.js', import.meta.url), 'utf8');
  assert.match(house, /if \(o\.glass\) buildBlinds\(height, 0\.02\)/);
  assert.match(house, /buildBlinds\(head, sill\)/);
  // With a blind the glazed door stands full height like a window, so the
  // blind travel is the whole door, not the cut interior wall height.
  assert.match(house, /doorFullHeight = exterior \|\| \(o\.type === 'door' && o\.glass && o\.blinds > 0\)/);
  assert.match(house, /head: o\.type === 'door' \? doorHeight : o\.head/);
  const editor = await readFile(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  assert.match(editor, /item\.type === 'door' && item\.glass === true \? bind\(t\('Blinds'\)/);
  const connections = await readFile(new URL('../../web/src/editor/connections.js', import.meta.url), 'utf8');
  assert.match(connections, /item\.type === 'door' && item\.glass === true/);
});
