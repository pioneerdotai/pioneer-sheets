import { setImmediate as yieldToIO } from "node:timers/promises";
import { migrateRuntimes } from "../agent/runtime-migration";
import { units, revisions, journal } from "./schema/documents";
import { migrate } from "drizzle-orm/pglite/migrator";
import { getTableColumns, isNull, isNotNull } from "drizzle-orm";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { and, eq, desc, asc, gt, lte } from "drizzle-orm";
import { mkdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const {
  sequence: _sequence,
  checkpointSequence: _checkpointSequence,
  checkpointSize: _checkpointSize,
  deltaBytes: _deltaBytes,
  ...documentInfo
} = getTableColumns(units);

async function directoryEntries(path: string) {
  try {
    return await readdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

export async function seedDatabase(path: string) {
  const template = resolve("postgres-template");
  if (
    (await directoryEntries(path)).length ||
    !(await directoryEntries(template)).length
  )
    return;

  // Publish the complete copy in one rename. An empty directory from a failed
  // initdb can be replaced, while a directory containing data is preserved.
  await mkdir(dirname(path), { recursive: true });
  const staging = await mkdtemp(`${path}.seed-`);
  try {
    await cp(template, staging, { recursive: true });
    await rename(staging, path);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export class Storage {
  client;
  db;
  path: string;
  private writer: Promise<unknown> = Promise.resolve();
  async write<T>(operation: () => PromiseLike<T>): Promise<T> {
    const pending = this.writer.catch(() => {}).then(async () => {
      // Yield between WASM writes so a busy queue cannot starve sockets and timers.
      await yieldToIO();
      return operation();
    });
    this.writer = pending;
    return pending;
  }
  async transaction<T>(
    operation: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return this.write(() => this.db.transaction(operation));
  }
  constructor(path: string) {
    const full = resolve(path);
    this.path = full;
    mkdirSync(dirname(full), { recursive: true });
    this.client = new PGlite(full, {
      // Leave room for the Node backend and agent worker in the App VM.
      startParams: [
        ...PGlite.defaultStartParams,
        "-c",
        "shared_buffers=8MB",
        "-c",
        "work_mem=2MB",
      ],
    });
    this.db = drizzle(this.client);
  }
  async init() {
    await migrate(this.db, { migrationsFolder: resolve("drizzle") });
    await migrateRuntimes(this);
  }
  async list(trash = false) {
    return this.db
      .select({ ...documentInfo, creator: revisions.actor })
      .from(units)
      .leftJoin(
        revisions,
        and(eq(revisions.documentId, units.id), eq(revisions.revision, 0)),
      )
      .where(trash ? isNotNull(units.deletedAt) : isNull(units.deletedAt))
      .orderBy(desc(units.updatedAt));
  }
  async info(id: string, reader: DatabaseReader = this.db) {
    return (
      await reader.select(documentInfo).from(units).where(eq(units.id, id))
    )[0];
  }
  async get(id: string) {
    return (await this.db.select().from(units).where(eq(units.id, id)))[0];
  }
  async history(id: string) {
    return this.db
      .select({
        revision: revisions.revision,
        actor: revisions.actor,
        message: revisions.message,
        createdAt: revisions.createdAt,
      })
      .from(revisions)
      .where(eq(revisions.documentId, id))
      .orderBy(desc(revisions.revision))
      .limit(100);
  }
  async version(id: string, revision: number) {
    return (
      await this.db
        .select()
        .from(revisions)
        .where(
          and(eq(revisions.documentId, id), eq(revisions.revision, revision)),
        )
    )[0];
  }
  async checkpoint(id: string, sequence: number) {
    return (
      await this.db
        .select()
        .from(journal)
        .where(
          and(
            eq(journal.documentId, id),
            eq(journal.kind, "checkpoint"),
            lte(journal.sequence, sequence),
          ),
        )
        .orderBy(desc(journal.sequence))
        .limit(1)
    )[0];
  }
  async deltas(id: string, after: number, through: number) {
    return this.db
      .select()
      .from(journal)
      .where(
        and(
          eq(journal.documentId, id),
          gt(journal.sequence, after),
          lte(journal.sequence, through),
        ),
      )
      .orderBy(asc(journal.sequence));
  }
  async close() {
    await this.writer.catch(() => {});
    await this.client.close();
  }
}

export type DatabaseTransaction = Parameters<
  Parameters<Storage["db"]["transaction"]>[0]
>[0];

export type DatabaseReader = Pick<DatabaseTransaction, "select">;
