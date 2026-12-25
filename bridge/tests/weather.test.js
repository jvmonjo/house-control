import assert from 'node:assert/strict';
import { test } from 'node:test';
import { weatherKind, weatherFog } from '../../web/src/weather.js';

test('WMO codes map to weather kinds', () => {
  assert.equal(weatherKind(0), 'clear');
  assert.equal(weatherKind(2), 'partly');
  assert.equal(weatherKind(3), 'cloudy');
  assert.equal(weatherKind(45), 'fog');
  assert.equal(weatherKind(53), 'drizzle');
  assert.equal(weatherKind(65), 'rain');
  assert.equal(weatherKind(75), 'snow');
  assert.equal(weatherKind(95), 'storm');
  assert.equal(weatherKind(999), 'cloudy');
});

test('fog stays subtle and clear skies have none', () => {
  assert.equal(weatherFog('clear'), 0);
  assert.ok(weatherFog('fog') > 0 && weatherFog('fog') <= 0.01);
  assert.ok(weatherFog('storm') <= weatherFog('fog'));
});
