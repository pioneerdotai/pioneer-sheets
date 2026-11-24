import {
  equal,
  object,
  type Snapshot,
} from "../../shared/documents/model/types";

type Change = { path: string[]; value?: unknown };
const MAX_CHANGES = 256;

export function snapshotChanges(before: Snapshot, after: Snapshot) {
  const changes: Change[] = [];
  const path: string[] = [];

  function visit(oldValue: unknown, newValue: unknown) {
    if (changes.length > MAX_CHANGES || oldValue === newValue) return;
    if (object(oldValue) && object(newValue)) {
      const previous = oldValue as Snapshot;
      const next = newValue as Snapshot;
      for (const key of Object.keys(previous)) {
        if (!Object.hasOwn(next, key)) compare(key, previous[key], undefined);
      }
      for (const key of Object.keys(next)) {
        compare(
          key,
          Object.hasOwn(previous, key) ? previous[key] : undefined,
          next[key],
        );
        if (changes.length > MAX_CHANGES) break;
      }
    } else if (!equal(oldValue, newValue)) {
      changes.push({ path: [...path], value: newValue });
    }
  }

  function compare(key: string, oldValue: unknown, newValue: unknown) {
    path.push(key);
    visit(oldValue, newValue);
    path.pop();
  }

  visit(before, after);
  return changes.length <= MAX_CHANGES ? changes : undefined;
}

function set(parent: Snapshot, key: string, value: unknown) {
  Object.defineProperty(parent, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function applySnapshotChanges(
  before: Snapshot,
  changes: Change[],
): Snapshot {
  const root = { ...before };
  const copies = new WeakSet([root]);
  for (const { path, value } of changes) {
    let parent = root;
    for (const key of path.slice(0, -1)) {
      if (!copies.has(parent[key])) {
        const child = { ...parent[key] };
        set(parent, key, child);
        copies.add(child);
      }
      parent = parent[key];
    }
    const key = path.at(-1)!;
    if (value === undefined) delete parent[key];
    else set(parent, key, value);
  }
  return root;
}
