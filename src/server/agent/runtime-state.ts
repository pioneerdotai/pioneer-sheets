import { createHash } from "node:crypto";

export interface RecordState {
  id: string;
  documentId: string;
  identityId: string;
  baseRevision: number;
  // View-only and out-of-order updates can advance sequence without a revision.
  baseSequence?: number;
  // Only retained if a pre-delta runtime cannot be matched to the journal.
  baseState?: string;
  state?: string;
  writerId?: number;
  delta: Buffer | null;
  fingerprint: string;
  generation: number;
  committedGeneration: number;
  closed: boolean;
  updatedAt: number;
  conflict?: { message: string; remoteRevision: number };
  submission?: {
    requestId: string;
    generation: number;
    status: "submitting" | "unknown" | "rejected" | "confirmed";
    revision?: number;
  };
}

export function contentKey(value: any): string {
  const canonical = JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .filter((key) => key !== "$axisEdits")
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return createHash("sha256").update(canonical).digest("hex");
}
