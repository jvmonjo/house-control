import assert from 'node:assert/strict';
import { test } from 'node:test';
import { weatherKind, daylightAt, weatherMood } from '../../web/src/weather.js';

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

test('daylight is bright at midday and dim at night', () => {
  assert.ok(daylightAt(12).sunI > daylightAt(0).sunI);
  assert.equal(daylightAt(12).isDay, true);
  assert.equal(daylightAt(0).isDay, false);
  assert.ok(daylightAt(19.5).el < daylightAt(12).el);
});

test('storm mood dims more than clear', () => {
  assert.ok(weatherMood('storm').dim < weatherMood('clear').dim);
  assert.ok(weatherMood('fog').fog > 0);
});
