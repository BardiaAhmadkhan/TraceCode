const batchId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validPreviewBatch(value) {
  return typeof value === 'string' && batchId.test(value);
}

export function attachmentKey(item) {
  const s = item.selection;
  if (s?.kind === 'workflow') return JSON.stringify(['workflow', s.id]);
  if (item.elementKey) return JSON.stringify(['element', item.run, item.elementKey]);
  if (s?.kind === 'control' && s.id && s.view)
    return JSON.stringify(['control', item.run, s.view, s.id, s.source, s.handlers]);
  if (item.pickId) return JSON.stringify(['pick', item.pickId]);
  if (s?.kind === 'file') return JSON.stringify(['file', s.file]);
  return JSON.stringify(s);
}

// Live identity answers “which control?”. Membership also identifies the saved group
// so removing a control from one group cannot remove it from another.
export function membershipKey(item) {
  return JSON.stringify([item.batch ?? null, attachmentKey(item)]);
}

export function confirmPreviewSelection(original, proposed, current) {
  const before = new Map(original.map((item) => [attachmentKey(item), item]));
  const after = new Map(proposed.map((item) => [attachmentKey(item), item]));
  const batch = original[0]?.batch;
  const belongs = (item) =>
    batch ? item.batch === batch : !item.batch && before.has(attachmentKey(item));
  const scope = current.filter(belongs);
  if (original.length && !scope.length) return current.slice();

  const members = [],
    scopedKeys = new Set(scope.map(attachmentKey));
  for (const item of scope) {
    const key = attachmentKey(item),
      initial = before.get(key),
      picked = after.get(key);
    if (!initial || item.pickId !== initial.pickId) members.push(item);
    else if (picked) members.push(picked.pickId && picked.pickId !== initial.pickId ? picked : item);
  }
  for (const [key, item] of after) {
    if (!before.has(key) && !scopedKeys.has(key)) members.push(item);
  }
  // A single added independently is idempotent. An explicitly saved group can
  // overlap any other group, even when both refer to the same live component.
  if (
    !original.length &&
    members.length === 1 &&
    current.some((item) => !item.batch && attachmentKey(item) === attachmentKey(members[0]))
  )
    return current.slice();
  const id = batch ?? (members.length > 1 ? crypto.randomUUID() : null);
  const saved = members.map((item) => (id ? { ...item, batch: id } : item));
  if (!original.length) return current.concat(saved);
  const result = [];
  let replaced = false;
  for (const item of current) {
    if (!belongs(item)) result.push(item);
    else if (!replaced) {
      for (const member of saved) result.push(member);
      replaced = true;
    }
  }
  return result;
}

export function normalizeBatches(items) {
  return items.map((item) => {
    if (item.batch === undefined || validPreviewBatch(item.batch)) return item;
    const { batch, ...single } = item;
    return single;
  });
}

export function attachmentGroups(items) {
  const result = [],
    batches = new Map();
  for (const [index, item] of items.entries()) {
    const isBatch = validPreviewBatch(item.batch);
    let group = isBatch && batches.get(item.batch);
    if (!group) {
      group = { kind: item.selection?.kind === 'workflow' ? 'workflow' : 'item', indexes: [] };
      result.push(group);
      if (isBatch) batches.set(item.batch, group);
    }
    group.indexes.push(index);
  }
  let number = 0;
  for (const group of result)
    if (validPreviewBatch(items[group.indexes[0]].batch)) {
      group.kind = 'group';
      group.number = ++number;
    }
  return result;
}

export function draftLabel(items, groups = attachmentGroups(items)) {
  if (items.every((i) => i.selection.kind === 'file')) return items.length + ' selected files';
  if (groups.every((g) => g.kind === 'item') || groups.length === 1)
    return items.length + (items.length === 1 ? ' selected item' : ' selected items');
  const counts = { workflow: 0, group: 0, item: 0 };
  for (const g of groups) counts[g.kind]++;
  return Object.entries(counts)
    .filter(([, count]) => count)
    .map(([kind, count]) => count + ' ' + kind + (count === 1 ? '' : 's'))
    .join(' · ');
}

export function workflowLabel(steps) {
  if (!steps?.length) return 'Recorded workflow';
  return steps.length === 1 ? steps[0].label : steps[0].label + ' → ' + steps.at(-1).label;
}
