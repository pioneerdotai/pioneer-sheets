import { beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq, sql } from "drizzle-orm";
import * as Y from "yjs";
import { actor } from "./identity";
import { OfficeService } from "../src/server/documents/service";
import { getFileService } from "../src/server/files/service";
import { AgentManager } from "../src/server/agent/manager";
import { Storage } from "../src/server/db/database";
import { agentRuntimes } from "../src/server/db/schema/agents";
import { journal, units } from "../src/server/db/schema/documents";
import { fileRefs } from "../src/server/db/schema/files";
import {
  base64,
  encode,
  fromUpdate,
  snapshot,
  writeSnapshot,
} from "../src/shared/documents/model";

beforeAll(() => execFileSync("bun", ["scripts/build-agent.ts"]));

async function initialSchema(store: Storage, dir: string) {
  const folder = join(dir, "old");
  mkdirSync(join(folder, "meta"), { recursive: true });
  const log = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8"));
  log.entries = log.entries.slice(0, 1);
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify(log));
  copyFileSync("drizzle/0000_initial.sql", join(folder, "0000_initial.sql"));
  await migrate(store.db, { migrationsFolder: folder });
}

test("upgrade a published database, verify exact causal bases, preserve ambiguous sessions, files, history, drafts and ACLs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sheet-upgrade-"));
  const who = actor("Owner").identity;
  const other = actor("Reader").identity;
  const make = () =>
    new OfficeService(new Storage(join(dir, "data")), "sheet", () => ({
      id: "book",
      name: "Original",
      styles: {},
      sheetOrder: ["main"],
      sheets: {
        main: {
          id: "main",
          name: "Main",
          rowCount: 20,
          columnCount: 10,
          cellData: { 0: { 0: { v: 5, t: 2 } } },
        },
      },
    }));
  let service = make();
  let manager: AgentManager | undefined;
  try {
    const store = service.storage;
    await initialSchema(store, dir);
    const files = getFileService(service);
    await files.ready;
    const { id } = await service.create(who);
    const data = Buffer.from("Report contents");
    const file = await files.put(who, {
      name: "report.txt",
      mime: "text/plain",
      data,
    });
    await files.attach(id, who, { fileId: file.id });
    await service.setMember(id, who, other.id, "viewer");
    const draft = await service.createDraft(id, who);
    // An old empty entry makes the draft's opening position ambiguous.
    await store.transaction(async (tx) => {
      await tx
        .insert(journal)
        .values({
          documentId: draft.id,
          sequence: 1,
          kind: "delta",
          codec: "raw",
          data: Buffer.from([0, 0]),
          rawSize: 2,
        });
      await tx
        .update(units)
        .set({ sequence: 1, deltaBytes: 2 })
        .where(eq(units.id, draft.id));
    });
    async function oldSession(
      documentId: string,
      runtimeId: string,
      pending = true,
    ) {
      const current = await service.get(documentId, who);
      const model = fromUpdate(Buffer.from(current.update, "base64"));
      const before = snapshot(model);
      const after = structuredClone(before);
      if (pending) {
        after.sheets.main.cellData[0][1] = { v: 10, f: "=A1*2", t: 2 };
        writeSnapshot(model, before, after);
      }
      const state = base64(encode(model));
      model.destroy();
      const fields = { id: runtimeId, documentId, identityId: who.id };
      const data = JSON.stringify({
        ...fields,
        baseRevision: current.revision,
        baseState: current.update,
        state,
        generation: pending ? 1 : 0,
        committedGeneration: 0,
        closed: true,
        updatedAt: Date.now(),
      });
      await store.transaction(async (tx) => {
        await files.pinInTransaction(
          tx,
          after,
          who,
          documentId,
          "runtime",
          runtimeId,
        );
        // The actual 0000 table has no delta column, even in the INSERT list.
        await tx.execute(sql`insert into agent_runtimes (id, document_id, identity_id, data)
          values (${runtimeId}, ${documentId}, ${who.id}, ${data})`);
      });
      return data;
    }
    const ambiguous = await oldSession(draft.id, "ambiguous");
    await oldSession(id, "clean", false);
    const advance = async (requestId: string) => {
      const current = await service.get(id, who);
      const model = fromUpdate(Buffer.from(current.update, "base64"));
      const vector = Y.encodeStateVector(model);
      model.getMap("unit").set("name", current.title);
      const update = base64(Y.encodeStateAsUpdate(model, vector));
      model.destroy();
      expect(
        (await service.update(id, who, { requestId, update })).revision,
      ).toBe(current.revision);
    };
    await advance("before-session");
    const position = (await store.get(id))!.sequence;
    const pending = await oldSession(id, "pending");
    await advance("after-session");
    await service.meta(id, who, "rename", "New title");
    const refs = await store.db
      .select()
      .from(fileRefs)
      .orderBy(fileRefs.scopeId, fileRefs.documentId);
    const history = await service.history(id, who);
    await service.close();
    service = make();
    await service.init();
    const row = async (key: string) =>
      (
        await service.storage.db
          .select()
          .from(agentRuntimes)
          .where(eq(agentRuntimes.id, key))
      )[0];
    const migrated = await row("pending");
    expect(JSON.parse(migrated.data).baseSequence).toBe(position);
    expect(migrated.data).not.toContain("baseState");
    expect(migrated.delta).toBeInstanceOf(Buffer);
    const replay = await service.journal.read(id, position);
    Y.applyUpdate(replay, migrated.delta!);
    expect(base64(encode(replay))).toBe(JSON.parse(pending).state);
    replay.destroy();
    expect((await row("clean")).delta).toBeNull();
    expect(JSON.parse((await row("clean")).data).baseSequence).toBe(
      position - 1,
    );
    expect((await row("ambiguous")).data).toBe(ambiguous);
    // Simulate interruption after the DDL and conversion of only some rows.
    await service.storage.db
      .update(agentRuntimes)
      .set({ data: pending, delta: null })
      .where(eq(agentRuntimes.id, "pending"));
    await service.close();
    service = make();
    await service.init();
    await service.init();
    expect(await row("pending")).toEqual(migrated);
    expect((await row("ambiguous")).data).toBe(ambiguous);
    expect(await service.history(id, who)).toEqual(history);
    expect((await service.version(id, 0, who)).name).toBe("Original");
    expect(await service.role(id, other)).toBe("viewer");
    expect((await service.get(draft.id, who)).draft?.sourceId).toBe(id);
    const reopened = getFileService(service);
    await reopened.ready;
    expect((await reopened.read(file.id, who)).data).toEqual(data);
    manager = new AgentManager(service);
    expect((await manager.open(id, who, "pending")).pending).toBe(true);
    expect(
      (await manager.export("pending", who)).snapshot.sheets.main.cellData[0][1]
        .f,
    ).toBe("=A1*2");
    expect(
      await service.storage.db
        .select()
        .from(fileRefs)
        .orderBy(fileRefs.scopeId, fileRefs.documentId),
    ).toEqual(refs);
    expect((await manager.commit("pending", who)).status).toBe("pull-required");
    expect((await manager.pull("pending", who)).status).toBe("synchronized");
    expect((await manager.commit("pending", who)).status).toBe("confirmed");
    expect((await row("pending")).delta).toBeNull();
    expect((await service.get(id, who)).title).toBe("New title");
    expect(
      (await service.get(id, who)).snapshot.sheets.main.cellData[0][1].f,
    ).toBe("=A1*2");
    await manager.open(draft.id, who, "ambiguous");
    expect(
      (await manager.export("ambiguous", who)).snapshot.sheets.main
        .cellData[0][1].v,
    ).toBe(10);
    await manager.execute("ambiguous", who, {
      mode: "write",
      code: 'workbook.getActiveSheet().getRange("C1").setValue(42)',
    });
    expect(JSON.parse((await row("ambiguous")).data).baseState).toBe(
      JSON.parse(ambiguous).baseState,
    );
    expect((await manager.pull("ambiguous", who)).status).toBe("synchronized");
    expect(JSON.parse((await row("ambiguous")).data).baseSequence).toBe(1);
    expect((await manager.commit("ambiguous", who)).status).toBe("confirmed");
    expect(
      (await service.get(draft.id, who)).snapshot.sheets.main.cellData[0][2].v,
    ).toBe(42);
  } finally {
    manager?.shutdown();
    if (!service.storage.client.closed) await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
