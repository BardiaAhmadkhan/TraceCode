export const toProject = new Set(
  [
    'picker',
    'picker-stop',
    'selection',
    'workflow-start',
    'workflow-stop',
    'studio-ready',
    'span-receipt',
    'flet-list',
    'page-status',
    'page-list',
    'page-open',
    'page-control',
  ].map((s) => 'tracecode.' + s),
);
export const fromProject = new Set(
  [
    'picker-ready',
    'picker-stopped',
    'picked',
    'pick-cancelled',
    'pick-exit-keys',
    'pick-finish',
    'pick-focus',
    'pick-help',
    'pick-presence',
    'preview-span',
    'interaction',
    'workflow-document',
    'workflow-ready',
    'workflow-drained',
    'workflow-gap',
    'flet-controls',
    'flet-disconnected',
    'flet-ready',
    'flet-status',
    'page-location',
    'page-external',
    'page-intent',
    'page-links',
    'page-stale',
  ].map((s) => 'tracecode.' + s),
);
export const sessionActions = [
  'pick',
  'record',
  'save',
  'finishPick',
  'cancelPick',
  'browse',
  'finishWorkflow',
  'cancelWorkflow',
];

// Reject oversized structured-clone messages before stringifying their contents.
// Strings and object graphs supplied by application code are not trusted.
export function sessionMessageBytes(message) {
  let nodes = 0,
    characters = 0;
  const visited = new Set();
  function fits(value, depth) {
    if (++nodes > 12000 || depth > 16) return false;
    if (typeof value === 'string') {
      characters += value.length;
      return characters <= 220000;
    }
    if (value === null || ['boolean', 'number', 'undefined'].includes(typeof value)) return true;
    if (
      typeof value !== 'object' ||
      visited.has(value) ||
      (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)
    )
      return false;
    visited.add(value);
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      characters += key.length;
      if (characters > 220000 || !fits(value[key], depth + 1)) return false;
    }
    visited.delete(value);
    return true;
  }
  if (!fits(message, 0)) return null;
  const size = new TextEncoder().encode(JSON.stringify(message)).length;
  return size <= 220000 ? size : null;
}
