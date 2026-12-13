import * as Y from "yjs";
import {
  base64,
  encode,
  fromUpdate,
  snapshot,
  validateSnapshot,
  writeSnapshot,
  type Kind,
} from "../../shared/documents/model";
import type { DocumentJournal } from "../documents/journal";
import { captureDelta } from "../documents/write-delta";
import { ServiceError } from "../documents/error";
import { applySnapshotChanges } from "./snapshot-changes";
import type { RecordState } from "./runtime-state";

async function base(journal: DocumentJournal, record: RecordState) {
  if (record.state) return fromUpdate(Buffer.from(record.state, "base64"));
  if (record.baseSequence === undefined)
    throw new Error("Missing runtime base");
  return journal.read(record.documentId, record.baseSequence);
}

export async function runtimeSnapshot(
  journal: DocumentJournal,
  record: RecordState,
) {
  const doc = await base(journal, record);
  try {
    if (record.delta) Y.applyUpdate(doc, record.delta);
    return snapshot(doc);
  } finally {
    doc.destroy();
  }
}

// Replay and edit in one Yjs transaction. Its update is emitted after GC, so
// replaced values are gone and the base's historical delete set is omitted.
export async function stage(
  journal: DocumentJournal,
  record: RecordState,
  kind: Kind,
  result: {
    changes?: Parameters<typeof applySnapshotChanges>[1];
    snapshot?: unknown;
  },
) {
  const doc = await base(journal, record);
  try {
    // Reuse only this private branch's writer. Never resume a published client.
    if (
      record.writerId !== undefined &&
      !doc.store.clients.has(record.writerId)
    )
      doc.clientID = record.writerId;
    const delta = captureDelta(doc, () =>
      doc.transact((transaction) => {
        if (record.delta) {
          Y.applyUpdate(doc, record.delta);
          // applyUpdate marks its enclosing transaction remote. The remaining
          // operations are local writes from this same private client.
          transaction.local = true;
        }
        const before = snapshot(doc);
        const after = result.changes
          ? applySnapshotChanges(before, result.changes)
          : result.snapshot;
        validateSnapshot(after, kind);
        if (after.id !== record.documentId)
          throw new ServiceError(400, "Cannot change runtime target");
        writeSnapshot(doc, before, after);
      }),
    );
    if (!delta || record.delta?.equals(delta)) return;
    if (record.state) {
      record.state = base64(encode(doc));
    } else {
      record.writerId = doc.clientID;
      record.delta = Buffer.from(delta);
    }
    record.generation++;
    return snapshot(doc);
  } finally {
    doc.destroy();
  }
}

// An ambiguous legacy position can still be rebased if the current document
// demonstrably contains the old causal base. Otherwise keep the private copy.
export async function legacyDelta(
  journal: DocumentJournal,
  record: RecordState,
  sequence: number,
) {
  if (!record.state || !record.baseState)
    throw new Error("Incomplete legacy runtime");
  const state = Buffer.from(record.state, "base64");
  const original = Buffer.from(record.baseState, "base64");
  const old = fromUpdate(original);
  try {
    Y.applyUpdate(old, state);
    if (!state.equals(encode(old)) || snapshot(old).id !== record.documentId)
      throw new ServiceError(409, "Cannot verify legacy runtime state");
  } finally {
    old.destroy();
  }
  const doc = await journal.read(record.documentId, sequence);
  try {
    const current = Buffer.from(encode(doc));
    Y.applyUpdate(doc, original);
    if (!current.equals(encode(doc)))
      throw new ServiceError(409, "Cannot verify legacy runtime base");
    const delta = captureDelta(doc, () => Y.applyUpdate(doc, state));
    const replay = fromUpdate(current);
    try {
      if (delta) Y.applyUpdate(replay, delta);
      if (!Buffer.from(encode(doc)).equals(encode(replay)))
        throw new ServiceError(409, "Cannot verify legacy runtime changes");
    } finally {
      replay.destroy();
    }
    return delta ? Buffer.from(delta) : null;
  } finally {
    doc.destroy();
  }
}

export function resetBase(
  record: RecordState,
  current: { baseRevision: number; baseSequence: number },
  delta: Buffer | null = null,
) {
  delete record.baseState;
  delete record.state;
  if (!delta) delete record.writerId;
  record.baseSequence = current.baseSequence;
  record.baseRevision = current.baseRevision;
  record.delta = delta;
}
