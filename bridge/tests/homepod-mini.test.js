import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// HomePod mini is a speaker model like the full-size HomePod.
test('homepod mini model is wired as a speaker everywhere', async () => {
  const furniture = await readFile(new URL('../../web/src/three/furniture.js', import.meta.url), 'utf8');
  assert.match(furniture, /homepodMini\(\{ color/);
  assert.match(furniture, /case 'homepodMini': return \[0\.1, 0\.1\]/);
  for (const path of ['../../web/src/config.js', '../../web/src/three/world.js', '../../bridge/src/hub.js', '../../web/src/editor/editor.js']) {
    const src = await readFile(new URL(path, import.meta.url), 'utf8');
    assert.match(src, /'homepodMini'/, path);
  }
  const editor = await readFile(new URL('../../web/src/editor/editor.js', import.meta.url), 'utf8');
  assert.match(editor, /homepodMini: t\('HomePod mini'\)/);
  assert.match(editor, /#f5c518/); // yellow colour preset
});
