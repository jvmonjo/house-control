import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  confirmBulkAction, bulkConfirmKind,
  controlsHiddenFromStorage, controlsStorageValue,
} from '../../web/src/ui/bulk-actions.js';

test('confirming runs the bulk command exactly once', async () => {
  let runs = 0;
  const ran = await confirmBulkAction(async () => true, () => { runs += 1; });
  assert.equal(ran, true);
  assert.equal(runs, 1);
});

test('cancelling never reaches the devices', async () => {
  let runs = 0;
  const ran = await confirmBulkAction(async () => false, () => { runs += 1; });
  assert.equal(ran, false);
  assert.equal(runs, 0);
});

test('the confirmation wording follows the action', () => {
  assert.equal(bulkConfirmKind({ on: true, scope: 'lights' }), 'lights-on');
  assert.equal(bulkConfirmKind({ on: false, scope: 'lights' }), 'lights-off');
  assert.equal(bulkConfirmKind({ on: true, scope: 'everything' }), 'all-on');
  assert.equal(bulkConfirmKind({ on: false, scope: 'everything' }), 'all-off');
  // The header power button also stops the ACs: the dialog must say so.
  assert.equal(bulkConfirmKind({ on: false, scope: 'everything', acsOn: 2 }), 'all-off-ac');
});

test('only an explicit stored preference hides the controls', () => {
  assert.equal(controlsHiddenFromStorage('hidden'), true);
  assert.equal(controlsHiddenFromStorage('shown'), false);
  assert.equal(controlsHiddenFromStorage(null), false);
  assert.equal(controlsHiddenFromStorage('anything-else'), false);
  assert.equal(controlsStorageValue(true), 'hidden');
  assert.equal(controlsStorageValue(false), 'shown');
});
