import * as Y from "yjs";
import { writeSnapshot, type Snapshot } from "../../shared/documents/model";

// Capture only the changes since the start of this operation. Encoding against
// a state vector also includes every historical deletion in the base document.
export function captureDelta(doc: Y.Doc, apply: () => void) {
  const updates: Uint8Array[] = [];
  const capture = (update: Uint8Array) => {
    updates.push(update);
  };
  doc.on("update", capture);
  try {
    apply();
  } finally {
    doc.off("update", capture);
  }
  return updates.length > 1 ? Y.mergeUpdates(updates) : updates[0];
}

export function writeDelta(doc: Y.Doc, before: Snapshot, after: Snapshot) {
  return captureDelta(doc, () => writeSnapshot(doc, before, after));
}
