// The gate in front of every "all the lights" action, and the remembered
// show/hide state of the control panel. Kept free of DOM and i18n so the
// bridge test suite can cover the behaviour that matters: a cancelled
// confirmation must never reach the devices.

/**
 * Ask first, run only on a yes. `ask` resolves true (confirm) or false
 * (cancel, Escape, backdrop); `run` is the device command itself.
 * Resolves whether the command ran.
 */
export async function confirmBulkAction(ask, run) {
  if (!(await ask())) return false;
  run();
  return true;
}

/** Which confirmation a bulk action needs, from what it is about to do. */
export function bulkConfirmKind({ on, scope, acsOn = 0 }) {
  if (scope === 'everything') return on ? 'all-on' : acsOn > 0 ? 'all-off-ac' : 'all-off';
  return on ? 'lights-on' : 'lights-off';
}

/** The stored panel preference: only an explicit 'hidden' hides the controls. */
export function controlsHiddenFromStorage(value) {
  return value === 'hidden';
}

export function controlsStorageValue(hidden) {
  return hidden ? 'hidden' : 'shown';
}
