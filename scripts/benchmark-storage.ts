// Run in a fresh process after bun scripts/build-agent.ts. Only uses a temporary cluster.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { actor } from "../tests/identity";
import { Storage } from "../src/server/db/database";
import { OfficeService } from "../src/server/documents/service";
import { AgentManager } from "../src/server/agent/manager";
import { agentRuntimes } from "../src/server/db/schema/agents";
import { journal } from "../src/server/db/schema/documents";
import { eq, sql } from "drizzle-orm";

const dir = mkdtempSync(join(process.cwd(), ".agent/benchmark-"));
const path = join(dir, "cluster");
const diskKiB = (directory = path) =>
  Number(
    execFileSync("du", ["-sk", directory], { encoding: "utf8" }).split(/\s/)[0],
  );
const user = actor("Owner").identity;
const book = (rows: number) => ({
  id: "book",
  name: "Test",
  styles: {},
  sheetOrder: ["main"],
  sheets: {
    main: {
      id: "main",
      name: "Main",
      rowCount: rows,
      columnCount: 10,
      cellData: Object.fromEntries(
        Array.from({ length: rows }, (_, i) => [
          i,
          Object.fromEntries(
            Array.from({ length: 10 }, (_, j) => [j, { v: i * 10 + j, t: 2 }]),
          ),
        ]),
      ),
    },
  },
});
const start = () =>
  new OfficeService(new Storage(path), "sheet", () => book(100));
const metrics: Record<string, unknown> = {};
async function time<T>(name: string, fn: () => Promise<T>) {
  const t = performance.now();
  const value = await fn();
  metrics[name + "Ms"] = +(performance.now() - t).toFixed(2);
  return value;
}
let service = start();
let manager = new AgentManager(service);
async function row(label: string) {
  const [r] = await service.storage.db.select().from(agentRuntimes);
  const sizes = await service.storage.db.execute(
    sql`select pg_column_size(r) as bytes from agent_runtimes r`,
  );
  metrics[label + "RowBytes"] = Number(sizes.rows[0].bytes);
  metrics[label + "Bytes"] =
    Buffer.byteLength(r.data) +
    ("delta" in r && Buffer.isBuffer(r.delta) ? r.delta.length : 0);
}
try {
  await service.init();
  metrics.emptyKiB = diskKiB();
  const { id } = await service.create(user);
  const { runtimeId: r } = await time("open", () => manager.open(id, user));
  await row("opened");
  const write = (n: number) =>
    manager.execute(r, user, {
      mode: "write",
      code: 'workbook.getActiveSheet().getRange("A1").setValue(' + n + ");",
    });
  await time("firstWrite", () => write(1001));
  await row("edited");
  await time("reads20", async () => {
    for (let i = 0; i < 20; i++)
      assert.equal(
        (
          await manager.execute(r, user, {
            mode: "read",
            code: 'return workbook.getActiveSheet().getRange("A1").getValue();',
          })
        ).value,
        1001,
      );
  });
  await time("commit", () => manager.commit(r, user));
  await manager.close(r, user);
  await row("closed");
  await manager.open(id, user, r);
  await time("writes20", async () => {
    for (let i = 0; i < 20; i++) await write(i + 2000);
  });
  await row("repeated");
  metrics.backendKiB = Math.round(process.memoryUsage().rss / 1024);
  metrics.workerKiB = Number(
    execFileSync(
      "ps",
      ["-o", "rss=", "-p", String(manager.pool.entries.get(r)!.process.pid)],
      { encoding: "utf8" },
    ).trim(),
  );
  await manager.close(r, user);
  manager.shutdown();
  await service.close();
  service = start();
  await service.init();
  manager = new AgentManager(service);
  await time("resume", () => manager.open(id, user, r));
  assert.equal(
    (await manager.export(r, user)).snapshot.sheets.main.cellData[0][0].v,
    2019,
  );
  await manager.commit(r, user);
  await manager.close(r, user);
  assert.equal(
    (await service.get(id, user)).snapshot.sheets.main.cellData[0][0].v,
    2019,
  );
  const small = await service.create(user, "Small", book(20));
  const value = (i: number) =>
    "Order status for item " +
    i +
    " shipped to distribution center, awaiting confirmation of delivery.";
  await time("edits300", async () => {
    for (let i = 1; i <= 300; i++)
      await service.mutate(
        small.id,
        user,
        (s) => {
          s.sheets.main.cellData[0][0].v = value(i);
        },
        "Change",
      );
  });
  const records = await service.storage.db
    .select()
    .from(journal)
    .where(eq(journal.documentId, small.id));
  metrics.checkpoints = records.filter((x) => x.kind === "checkpoint").length;
  metrics.journalBytes = records.reduce((n, x) => n + x.data.length, 0);
  metrics.rawBytes = records.reduce((n, x) => n + x.rawSize, 0);
  await time("coldGet10", async () => {
    for (let i = 0; i < 10; i++) {
      service.journal.discard(id);
      assert.equal(
        (await service.get(id, user)).snapshot.sheets.main.cellData[0][0].v,
        2019,
      );
    }
  });
  await time("history10", async () => {
    for (let i = 0; i < 10; i++)
      assert.equal(
        (await service.version(small.id, 275, user)).sheets.main.cellData[0][0]
          .v,
        value(275),
      );
  });
  metrics.relations = (
    await service.storage.db.execute(
      sql`select relname,pg_total_relation_size(relid)::int bytes from pg_stat_user_tables where schemaname='public' order by bytes desc limit 6`,
    )
  ).rows;
  metrics.afterWorkKiB = Math.round(process.memoryUsage().rss / 1024);
  manager.shutdown();
  await service.close();
  metrics.finalKiB = diskKiB();
  metrics.walKiB = diskKiB(join(path, "pg_wal"));
  console.log(JSON.stringify(metrics));
} finally {
  manager.shutdown();
  if (!service.storage.client.closed) await service.close();
  rmSync(dir, { recursive: true, force: true });
}
