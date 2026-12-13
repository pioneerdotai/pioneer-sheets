import { and, asc, eq, gt, isNull, like } from "drizzle-orm";
import * as Y from "yjs";
import { encode, snapshot } from "../../shared/documents/model";
import type { Storage } from "../db/database";
import { agentRuntimes as rows } from "../db/schema/agents";
import { DocumentJournal } from "../documents/journal";
import { decodeRecord } from "../documents/record-codec";
import { captureDelta } from "../documents/write-delta";
import { contentKey, type RecordState } from "./runtime-state";

type Legacy = RecordState & { baseState: string; state: string };

// A revision bounds an interval. Within it, viewport changes, pending updates
// and even replacements with identical cell values can change Yjs identities.
async function findBase(
  storage: Storage,
  journal: DocumentJournal,
  { documentId: id, baseRevision, baseState }: Legacy,
) {
  const first = await storage.version(id, baseRevision);
  if (!first) return;
  const next = await storage.version(id, baseRevision + 1);
  const last = next ? next.sequence - 1 : (await storage.get(id))?.sequence;
  if (last === undefined || last < first.sequence) return;
  // The common single-position case still gets the full byte check in convert.
  if (first.sequence === last) return last;
  const expected = Buffer.from(baseState, "base64");
  // Reject different clocks cheaply before comparing the full causal state.
  const expectedDoc = new Y.Doc();
  let clocks: Buffer;
  try {
    Y.applyUpdate(expectedDoc, expected);
    clocks = Buffer.from(Y.encodeStateVector(expectedDoc));
  } finally {
    expectedDoc.destroy();
  }
  let doc = await journal.read(id, first.sequence);
  try {
    let match: number | undefined;
    for (let seq = first.sequence; seq <= last; seq++) {
      if (seq !== first.sequence) {
        const [row] = await storage.deltas(id, seq - 1, seq);
        if (!row) return;
        if (row.kind === "checkpoint") {
          doc.destroy();
          doc = new Y.Doc();
        }
        Y.applyUpdate(doc, await decodeRecord(row));
      }
      if (
        clocks.equals(Y.encodeStateVector(doc)) &&
        expected.equals(encode(doc))
      ) {
        // Old clients logged empty updates. Don't guess which side of
        // such a record the session was opened on.
        if (match !== undefined) return;
        match = seq;
      }
    }
    return match;
  } finally {
    doc.destroy();
  }
}

async function convert(
  storage: Storage,
  journal: DocumentJournal,
  row: typeof rows.$inferSelect,
) {
  const record: Legacy = JSON.parse(row.data);
  if (
    record.id !== row.id ||
    record.documentId !== row.documentId ||
    record.identityId !== row.identityId ||
    !record.baseState ||
    !record.state
  )
    return;
  const baseSequence = await findBase(storage, journal, record);
  if (baseSequence === undefined) return;
  const doc = await journal.read(row.documentId, baseSequence);
  try {
    const { state, baseState, ...metadata } = record;
    if (!Buffer.from(baseState, "base64").equals(encode(doc))) return;
    const pending = record.generation > record.committedGeneration;
    if (!pending && state !== baseState) return;
    const target = Buffer.from(state, "base64");
    const bytes = pending
      ? captureDelta(doc, () => Y.applyUpdate(doc, target))
      : undefined;
    if (pending && !bytes) return;
    // Verify the exact replay a cold worker will use, including delete sets
    // and unresolved Yjs dependencies. A snapshot comparison is insufficient.
    const replay = bytes
      ? await journal.read(row.documentId, baseSequence)
      : doc;
    try {
      if (bytes) Y.applyUpdate(replay, bytes);
      if (!target.equals(encode(replay))) return;
      const data = snapshot(replay);
      if (data.id !== row.documentId) return;
      return {
        data: JSON.stringify({
          ...metadata,
          baseSequence,
          fingerprint: contentKey(data),
        }),
        delta: bytes ? Buffer.from(bytes) : null,
      };
    } finally {
      if (replay !== doc) replay.destroy();
    }
  } finally {
    doc.destroy();
  }
}

// Drizzle adds the nullable column first. Each verified row is replaced in
// one statement. Interrupted upgrades resume from the remaining legacy rows.
export async function migrateRuntimes(storage: Storage) {
  const journal = new DocumentJournal(storage);
  let cursor: string | undefined;
  for (;;) {
    const [row] = await storage.db
      .select()
      .from(rows)
      .where(
        and(
          isNull(rows.delta),
          like(rows.data, '%"baseState":%'),
          cursor === undefined ? undefined : gt(rows.id, cursor),
        ),
      )
      .orderBy(asc(rows.id))
      .limit(1);
    if (!row) return;
    cursor = row.id;
    let converted;
    try {
      converted = await convert(storage, journal, row);
    } catch {
      // An unreadable legacy session must not prevent opening other sheets.
      console.warn("Cannot verify legacy agent runtime", row.id);
    }
    if (converted)
      await storage.db
        .update(rows)
        .set(converted)
        .where(
          and(eq(rows.id, row.id), eq(rows.data, row.data), isNull(rows.delta)),
        );
  }
}
