import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Doors gain colour, double leaf and glass, like windows have panes.
test('door colour, double leaf and glass are wired through', async () => {
  const config = await readFile(new URL('../../web/src/config.js', import.meta.url), 'utf8');
  assert.match(config, /type === 'door' \|\| type === 'window'\) && o\.panes === 2|\(type === 'window' \|\| type === 'door'\) && o\.panes === 2/);
  assert.match(config, /glass: o\.glass === true/);
  const house = await readFile(new URL('../../web/src/three/house.js', import.meta.url), 'utf8');
  assert.match(house, /o\.glass/);
  assert.match(house, /buildLeaf\(unit\.sash2, -1\)/);
  const editor = await readFile(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  assert.match(editor, /Door colour \(hex, optional\)/);
});
