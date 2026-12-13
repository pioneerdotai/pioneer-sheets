import { contentKey, type RecordState } from "./runtime-state";
import { getFileService } from "../files/service";
import { and, eq, sql } from "drizzle-orm";
import { agentRuntimes as runtimeRows } from "../db/schema/agents";
import { randomUUID } from "node:crypto";
import {
  legacyDelta,
  resetBase,
  runtimeSnapshot,
  stage,
} from "./runtime-model";
import { ServiceError } from "../documents/error";
import { OfficeService } from "../documents/service";
import type { Identity, IdentityReference } from "../../shared/types";
import {
  base64,
  validateSnapshot,
  type Snapshot,
} from "../../shared/documents/model";
import { getAgentLibrary } from "./library";
import { RuntimePool, type WorkerCall } from "./pool";

const allPools = new Set<RuntimePool>();

const managers = new WeakMap<OfficeService, AgentManager>();

export function getAgentManager(service: OfficeService) {
  let manager = managers.get(service);
  if (!manager) {
    manager = new AgentManager(service);
    managers.set(service, manager);
  }
  return manager;
}

export class AgentManager {
  pool: RuntimePool;
  constructor(
    public service: OfficeService,
    poolOptions: ConstructorParameters<typeof RuntimePool>[0] = {},
  ) {
    this.pool = new RuntimePool(poolOptions);
    allPools.add(this.pool);
  }
  private async read(
    id: string,
    who: IdentityReference,
    allowClosed = false,
    includeDelta = false,
  ): Promise<RecordState> {
    const [row] = await this.service.storage.db
      .select({
        data: runtimeRows.data,
        documentId: runtimeRows.documentId,
        ...(includeDelta ? { delta: runtimeRows.delta } : {}),
      })
      .from(runtimeRows)
      .where(and(eq(runtimeRows.id, id), eq(runtimeRows.identityId, who.id)))
      .limit(1);
    if (!row) throw new ServiceError(404, "Agent runtime not found");
    const record: RecordState = {
      ...JSON.parse(row.data),
      delta: row.delta ?? null,
    };
    if (
      record.id !== id ||
      record.documentId !== row.documentId ||
      record.identityId !== who.id
    )
      throw new Error("Invalid runtime identity");
    if (
      includeDelta &&
      !record.state &&
      !record.delta &&
      record.generation > record.committedGeneration
    )
      throw new Error("Missing staged document update");
    await this.service.require(record.documentId, who);
    if (record.closed && !allowClosed)
      throw new ServiceError(409, "RUNTIME_CLOSED");
    return record;
  }
  private async load(
    record: RecordState,
    rpc: WorkerCall,
    entry: { loaded?: string },
    data?: Snapshot,
  ) {
    if (record.fingerprint && entry.loaded === record.fingerprint) return;
    if (!data) {
      if (
        !record.state &&
        !record.delta &&
        record.generation > record.committedGeneration
      ) {
        const [row] = await this.service.storage.db
          .select({ delta: runtimeRows.delta })
          .from(runtimeRows)
          .where(eq(runtimeRows.id, record.id));
        if (!row?.delta) throw new Error("Missing staged document update");
        record.delta = row.delta;
      }
      data = await runtimeSnapshot(this.service.journal, record);
    }
    record.fingerprint ??= contentKey(data);
    await rpc("load", {
      kind: this.service.kind,
      snapshot: data,
      fingerprint: record.fingerprint,
    });
    entry.loaded = record.fingerprint;
  }

  private async save(
    record: RecordState,
    who: IdentityReference,
    snapshotData?: Snapshot,
  ) {
    record.updatedAt = Date.now();
    if (snapshotData) record.fingerprint = contentKey(snapshotData);
    const { delta, ...metadata } = record;
    const encoded = JSON.stringify(metadata);
    if (!snapshotData) {
      // Submission status and closing a session do not change its file pins.
      await this.service.storage.write(() =>
        this.service.storage.db
          .update(runtimeRows)
          .set({ data: encoded })
          .where(
            and(
              eq(runtimeRows.id, record.id),
              eq(runtimeRows.identityId, who.id),
            ),
          ),
      );
      return;
    }
    const files = getFileService(this.service);
    await files.ready;
    await this.service.storage.transaction(async (tx) => {
      await files.pinInTransaction(
        tx,
        snapshotData,
        who,
        record.documentId,
        "runtime",
        record.id,
      );
      await tx
        .insert(runtimeRows)
        .values({
          id: record.id,
          documentId: record.documentId,
          identityId: record.identityId,
          data: encoded,
          delta,
        })
        .onConflictDoUpdate({
          target: runtimeRows.id,
          set: { data: sql`excluded.data`, delta: sql`excluded.delta` },
        });
    });
  }
  async open(documentId: string, who: Identity, resumeId?: string) {
    if (resumeId)
      return this.service.locked("agent:" + resumeId, () =>
        this.openRuntime(documentId, who, resumeId),
      );
    return this.openRuntime(documentId, who);
  }
  private async openRuntime(
    documentId: string,
    who: Identity,
    resumeId?: string,
  ) {
    let record: RecordState;
    let data: Snapshot | undefined;
    if (resumeId) {
      await this.documentInfo(documentId, who);
      record = await this.read(resumeId, who, true);
      if (record.documentId !== documentId)
        throw new ServiceError(400, "Runtime target mismatch");
      record.closed = false;
    } else {
      const current = await this.service.published(documentId, who);
      data = current.data;
      record = {
        id: randomUUID(),
        documentId,
        identityId: who.id,
        baseRevision: current.baseRevision,
        baseSequence: current.baseSequence,
        delta: null,
        fingerprint: "",
        generation: 0,
        committedGeneration: 0,
        closed: false,
        updatedAt: Date.now(),
      };
    }
    if (data) await this.save(record, who, data);
    await this.pool.lease(record.id, (rpc, entry) =>
      this.load(record, rpc, entry, data),
    );
    if (resumeId) await this.save(record, who);
    this.service.presence(record.documentId, who, "runtime:" + record.id);
    return this.describe(record, who);
  }
  private async describe(record: RecordState, who: IdentityReference) {
    const current = await this.documentInfo(record.documentId, who);
    return {
      runtimeId: record.id,
      documentId: record.documentId,
      kind: this.service.kind,
      worktree: current.draft ?? null,
      role: current.role,
      baseRevision: record.baseRevision,
      remoteRevision: current.revision,
      hasRemoteChanges: record.baseRevision !== current.revision,
      pending: record.generation > record.committedGeneration,
      connected: !record.closed,
      phase: record.closed
        ? "closed"
        : record.conflict
          ? "conflict"
          : current.role === "viewer"
            ? "read-only"
            : "active",
      conflict: record.conflict ?? null,
      generation: record.generation,
      submission: record.submission ?? null,
      pool: this.pool.stats(),
    };
  }
  private documentInfo(id: string, who: IdentityReference) {
    return this.service.locked(id, () => this.service.describe(id, who));
  }
  async state(id: string, who: IdentityReference) {
    return this.describe(await this.read(id, who, true), who);
  }
  async execute(
    id: string,
    who: IdentityReference,
    input: {
      mode: "read" | "write";
      code: string;
      timeoutMs?: number;
      resourceIds?: string[];
    },
  ) {
    if (!["read", "write"].includes(input.mode))
      throw new ServiceError(400, "Invalid execution mode");
    return this.service.locked("agent:" + id, async () => {
      const record = await this.read(id, who, false, input.mode === "write");
      const current = await this.documentInfo(record.documentId, who);
      if (input.mode === "write" && record.conflict)
        throw new ServiceError(
          409,
          "RUNTIME_CONFLICT: pull or discard before editing",
        );
      if (
        input.mode === "write" &&
        ["unknown", "submitting"].includes(record.submission?.status ?? "")
      )
        throw new ServiceError(
          409,
          "COMMIT_OUTCOME_UNCERTAIN: retry commit before further writes",
        );
      if (input.mode === "write" && current.role === "viewer")
        throw new ServiceError(403, "RUNTIME_READ_ONLY");
      const result = await this.pool.lease(id, async (rpc, entry) => {
        await this.load(record, rpc, entry);
        const resources: Record<string, any> = {};
        let size = 0;
        for (const resourceId of new Set(input.resourceIds ?? [])) {
          let r: { data: Buffer; mimeType: string };
          try {
            r = await getAgentLibrary(this.service).export(who, resourceId);
          } catch (error) {
            if (!(error instanceof ServiceError) || error.status !== 404)
              throw error;
            try {
              const file = await getFileService(this.service).read(
                resourceId,
                who,
              );
              r = { data: file.data, mimeType: file.mime };
            } catch (fileError) {
              if (fileError instanceof ServiceError && fileError.status === 404)
                throw error;
              throw fileError;
            }
          }
          size += r.data.length;
          if (size > 20_000_000)
            throw new ServiceError(413, "BOUND_RESOURCES_TOO_LARGE");
          resources[resourceId] = {
            mimeType: r.mimeType,
            base64: r.data.toString("base64"),
          };
        }
        const executed = await rpc("execute", {
          ...input,
          resources,
          fingerprint: record.fingerprint,
        });
        entry.loaded = executed.fingerprint;
        return executed;
      });
      if (input.mode === "write" && result.changed) {
        const data = await stage(
          this.service.journal,
          record,
          this.service.kind,
          result,
        );
        if (data) await this.save(record, who, data);
      }
      return {
        value: result.value,
        mutations: result.mutations,
        committed: false,
        state: await this.describe(record, who),
      };
    });
  }
  private withRuntime<T>(
    id: string,
    who: IdentityReference,
    read: (record: RecordState, rpc: WorkerCall) => Promise<T>,
  ): Promise<T> {
    return this.service.locked("agent:" + id, async () => {
      const record = await this.read(id, who);
      return this.pool.lease(id, async (rpc, entry) => {
        await this.load(record, rpc, entry);
        return read(record, rpc);
      });
    });
  }
  async capabilities(id: string, who: IdentityReference) {
    return this.withRuntime(id, who, (_record, rpc) => rpc("capabilities", {}));
  }
  async inspect(
    id: string,
    who: IdentityReference,
    query: import("./inspection").InspectionQuery,
  ) {
    return this.withRuntime(id, who, async (record, rpc) => {
      const content = await rpc("inspect", query);
      return { target: await this.describe(record, who), content };
    });
  }
  async pull(id: string, who: IdentityReference) {
    return this.service.locked("agent:" + id, async () => {
      const record = await this.read(id, who, false, true);
      if (["unknown", "submitting"].includes(record.submission?.status ?? ""))
        throw new ServiceError(
          409,
          "COMMIT_OUTCOME_UNCERTAIN: retry commit before pull",
        );
      const current = await this.service.published(record.documentId, who);
      // Replay the same private delta on the newer base. Keep the previous
      // base intact if the merged document is invalid.
      let data: Snapshot;
      let delta = record.delta;
      try {
        if (record.state) {
          delta = await legacyDelta(
            this.service.journal,
            record,
            current.baseSequence,
          );
          if (!delta && record.generation > record.committedGeneration)
            delta = Buffer.from([0, 0]);
        }
        data = delta
          ? await runtimeSnapshot(this.service.journal, {
              ...record,
              state: undefined,
              baseSequence: current.baseSequence,
              delta,
            })
          : current.data;
        validateSnapshot(data, this.service.kind);
      } catch (error) {
        record.conflict = {
          message: error instanceof Error ? error.message : String(error),
          remoteRevision: current.baseRevision,
        };
        await this.save(record, who);
        return {
          status: "conflict",
          conflict: record.conflict,
          state: await this.describe(record, who),
        };
      }
      record.conflict = undefined;
      resetBase(record, current, delta);
      await this.save(record, who, data);
      this.pool.forgetState(id);
      return {
        status: "synchronized",
        state: await this.describe(record, who),
      };
    });
  }
  async commit(id: string, who: IdentityReference) {
    return this.service.locked("agent:" + id, async () => {
      const record = await this.read(id, who, false, true);
      if (record.conflict)
        return {
          status: "conflict",
          conflict: record.conflict,
          state: await this.describe(record, who),
        };
      if (record.generation === record.committedGeneration)
        return {
          status: "nothing-to-commit",
          state: await this.describe(record, who),
        };
      const current = await this.documentInfo(record.documentId, who);
      if (current.role === "viewer")
        throw new ServiceError(403, "RUNTIME_READ_ONLY");
      const requestId = "runtime:" + id + ":" + record.generation;
      // The receipt is checked by service.update before revision comparison, so
      // a lost response after a commit is safely recoverable using this same ID.
      const delta = record.state
        ? ((await legacyDelta(
            this.service.journal,
            record,
            (await this.service.published(record.documentId, who)).baseSequence,
          )) ?? Buffer.from([0, 0]))
        : record.delta;
      if (!delta) throw new Error("Missing staged document update");
      const update = base64(delta);
      record.submission = {
        requestId,
        generation: record.generation,
        status: "submitting",
      };
      await this.save(record, who);
      let receipt;
      try {
        receipt = await this.service.update(record.documentId, who, {
          update,
          requestId,
          expectedRevision: record.baseRevision,
          message: "Agent Facade commit",
        });
      } catch (error) {
        record.submission.status =
          error instanceof ServiceError &&
          error.status >= 400 &&
          error.status < 500
            ? "rejected"
            : "unknown";
        await this.save(record, who);
        if (record.submission.status === "rejected") {
          if (error instanceof ServiceError && error.status === 409)
            return {
              status: "pull-required",
              state: await this.describe(record, who),
            };
          throw error;
        }
        return {
          status: "unknown",
          requestId,
          error: error instanceof Error ? error.message : String(error),
          state: await this.describe(record, who),
        };
      }
      const confirmed = await this.service.published(record.documentId, who);
      resetBase(record, confirmed);
      record.committedGeneration = record.generation;
      record.submission = {
        requestId,
        generation: record.generation,
        status: "confirmed",
        revision: receipt.revision,
      };
      await this.save(record, who, confirmed.data);
      return { status: "confirmed", state: await this.describe(record, who) };
    });
  }
  async export(id: string, who: IdentityReference) {
    return this.withRuntime(id, who, async (record, rpc) => {
      const exported = await rpc("export", {});
      return {
        snapshot: exported.snapshot,
        state: await this.describe(record, who),
      };
    });
  }
  async close(id: string, who: IdentityReference) {
    return this.service.locked("agent:" + id, async () => {
      const record = await this.read(id, who, true);
      record.closed = true;
      await this.save(record, who);
      this.pool.invalidate(id);
      this.service.leave(record.documentId, "runtime:" + record.id);
      return {
        closed: true,
        pendingPreserved: record.generation > record.committedGeneration,
        runtimeId: id,
      };
    });
  }
  async discard(id: string, who: IdentityReference) {
    return this.service.locked("agent:" + id, async () => {
      const record = await this.read(id, who);
      if (["unknown", "submitting"].includes(record.submission?.status ?? ""))
        throw new ServiceError(
          409,
          "COMMIT_OUTCOME_UNCERTAIN: retry commit before discard",
        );
      const current = await this.service.published(record.documentId, who);
      record.submission = undefined;
      record.conflict = undefined;
      resetBase(record, current);
      record.committedGeneration = record.generation;
      await this.save(record, who, current.data);
      this.pool.invalidate(id);
      return this.describe(record, who);
    });
  }
  shutdown() {
    this.pool.close();
    allPools.delete(this.pool);
  }
}

export function shutdownAgentRuntimes() {
  for (const pool of allPools) pool.close();
  allPools.clear();
}
