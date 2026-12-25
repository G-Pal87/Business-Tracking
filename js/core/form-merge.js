// Saving a form that was open while a sync brought in someone else's change:
// only what the person actually edited is written over the latest record.

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Fields of `values` that differ from what the form showed when it opened.
export function changedFields(initial, values) {
  return Object.fromEntries(Object.entries(values).filter(([k, v]) => !same(v, initial[k])));
}

// A list of { id } items (documents, folders): removals, additions and edits
// made in the form are applied to the latest list; everything else is kept.
export function mergeById(latest = [], opened = [], edited = []) {
  const before = new Map(opened.map(x => [x.id, x]));
  const after = new Map(edited.map(x => [x.id, x]));
  const out = [];
  for (const x of latest) {
    const was = before.get(x.id), now = after.get(x.id);
    if (was && !now) continue;
    out.push(now && !same(now, was) ? now : x);
  }
  const have = new Set(out.map(x => x.id));
  out.push(...edited.filter(x => !before.has(x.id) && !have.has(x.id)));
  return out;
}
