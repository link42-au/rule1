import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { describe, expect, it, vi } from "vitest";
import { dispatchRule1Query } from "./queries";
import {
  assertSameOriginAssets,
  buildRuntimeAssetUrls,
  createRuntimeDependencies,
  initializeRule1Database,
  parseArtifactManifest,
  verifyDatabaseBytes,
  type DatabaseLoadProgress,
} from "./runtime";

const SHA = "11".repeat(32);
const urls = {
  moduleUrl: "https://rule1.link42.app/vendor/sqlite/index.mjs",
  manifestUrl: "https://rule1.link42.app/data/rule1-artifact-manifest.json",
  databaseUrl: "https://rule1.link42.app/data/rule1.sqlite3",
};
const manifest = {
  format_version: 1 as const,
  database: { path: "rule1.sqlite3", sha256: SHA, size_bytes: 3 },
};

const digest = (hex: string): ArrayBuffer =>
  Uint8Array.from(hex.match(/../g) ?? [], (part) => Number.parseInt(part, 16)).buffer;

class FakeDatabase {
  pointer = 7;
  close = vi.fn();
  checkRc = vi.fn();
  selectValue: ReturnType<typeof vi.fn>;
  exec = vi.fn((options: { resultRows?: Record<string, unknown>[] }) => {
    options.resultRows?.push({ value: "ok" });
    return this;
  });
  selectObjects = vi.fn(() => [{ value: "ok" }]);

  constructor(
    readonly filename: string,
    quickCheck: (filename: string) => unknown,
  ) {
    this.selectValue = vi.fn((sql: string) => (sql === "PRAGMA quick_check" ? quickCheck(filename) : undefined));
  }
}

const sqliteMock = (install: () => Promise<unknown>, quickCheck: (filename: string) => unknown = () => "ok") => {
  const databases: FakeDatabase[] = [];
  class DB extends FakeDatabase {
    constructor(filename = ":memory:") {
      super(filename, quickCheck);
      databases.push(this);
    }
  }
  const deserialize = vi.fn(() => 0);
  const sqlite = {
    version: { libVersion: "3.53.0" },
    installOpfsSAHPoolVfs: install,
    oo1: { DB },
    wasm: { allocFromTypedArray: vi.fn(() => 99) },
    capi: {
      SQLITE_DESERIALIZE_FREEONCLOSE: 1,
      SQLITE_DESERIALIZE_READONLY: 4,
      sqlite3_deserialize: deserialize,
    },
  } as unknown as Sqlite3Static;
  return { sqlite, databases, deserialize };
};

const opfsPool = (initialFilenames: string[]) => {
  const filenames = [...initialFilenames];
  const pool = {
    getFileNames: vi.fn(() => [...filenames]),
    unlink: vi.fn((filename: string) => {
      const index = filenames.indexOf(filename);
      if (index === -1) return false;
      filenames.splice(index, 1);
      return true;
    }),
    importDb: vi.fn(async (filename: string, bytes: ArrayBuffer) => {
      if (!filenames.includes(filename)) filenames.push(filename);
      return bytes.byteLength;
    }),
    vfsName: "rule1-opfs-sahpool",
  };
  return { filenames, pool };
};

const response = (body: unknown) =>
  ({
    ok: true,
    status: 200,
    json: vi.fn(async () => body),
    arrayBuffer: vi.fn(async () => body),
    body: null,
    headers: new Headers(),
  }) as unknown as Response;

describe("browser SQLite runtime", () => {
  it("strictly validates the artifact manifest", () => {
    expect(parseArtifactManifest(manifest)).toEqual(manifest);
    expect(() => parseArtifactManifest({ ...manifest, database: { ...manifest.database, sha256: "bad" } })).toThrow(
      "manifest is invalid",
    );
  });

  it("rejects cross-origin runtime assets", () => {
    expect(() => assertSameOriginAssets(urls, "https://rule1.link42.app/")).not.toThrow();
    expect(() =>
      assertSameOriginAssets(
        { ...urls, databaseUrl: "https://example.com/rule1.sqlite3" },
        "https://rule1.link42.app/",
      ),
    ).toThrow("application origin");
  });

  it("builds all static assets at the custom-domain root", () => {
    expect(buildRuntimeAssetUrls("", "https://rule1.link42.app/explorer/")).toEqual(urls);
  });

  it("keeps the WorkerGlobalScope receiver when calling fetch", async () => {
    const subtle = { digest: vi.fn() } as unknown as SubtleCrypto;
    const scope = {
      crypto: { subtle },
      fetch(this: unknown) {
        if (this !== scope) throw new TypeError("Illegal invocation");
        return Promise.resolve(response({ ok: true }));
      },
    };
    const unboundFetch = scope.fetch;
    expect(() => unboundFetch()).toThrow("Illegal invocation");

    const dependencies = createRuntimeDependencies(scope as unknown as typeof globalThis);
    await expect(dependencies.fetch("https://rule1.link42.app/data/manifest.json")).resolves.toBeDefined();
  });

  it("checks both database size and SHA-256", async () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const subtle = { digest: vi.fn(async () => digest(SHA)) } as unknown as SubtleCrypto;
    await expect(verifyDatabaseBytes(bytes, manifest, subtle)).resolves.toBeUndefined();
    await expect(verifyDatabaseBytes(new Uint8Array([1]).buffer, manifest, subtle)).rejects.toThrow("size");
  });

  it("reuses the checksum-keyed OPFS database without downloading it", async () => {
    const filename = `/rule1-${SHA}.sqlite3`;
    const { pool } = opfsPool([filename]);
    const { sqlite } = sqliteMock(async () => pool);
    const fetchMock = vi.fn(async () => response(manifest));

    const onProgress = vi.fn();
    const runtime = await initializeRule1Database(
      sqlite,
      urls,
      {
        fetch: fetchMock as unknown as typeof fetch,
        subtle: { digest: vi.fn() } as unknown as SubtleCrypto,
      },
      onProgress,
    );

    expect(runtime.storage).toBe("opfs");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(pool.importDb).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
    await expect(runtime.executor.all("select 1")).resolves.toEqual([{ value: "ok" }]);
  });

  it("replaces a cached database which fails its integrity check", async () => {
    const filename = `/rule1-${SHA}.sqlite3`;
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const { filenames, pool } = opfsPool([filename]);
    let checks = 0;
    const { sqlite, databases } = sqliteMock(
      async () => pool,
      () => (++checks === 1 ? "database disk image is malformed" : "ok"),
    );
    const fetchMock = vi.fn().mockResolvedValueOnce(response(manifest)).mockResolvedValueOnce(response(bytes));

    const runtime = await initializeRule1Database(sqlite, urls, {
      fetch: fetchMock as unknown as typeof fetch,
      subtle: { digest: vi.fn(async () => digest(SHA)) } as unknown as SubtleCrypto,
    });

    expect(databases[0]?.close).toHaveBeenCalledOnce();
    expect(pool.unlink).toHaveBeenCalledWith(filename);
    expect(pool.importDb).toHaveBeenCalledWith(filename, bytes);
    expect(filenames).toEqual([filename]);
    expect(runtime.storage).toBe("opfs");
  });

  it("retires the previous catalogue only after its replacement is verified and opened", async () => {
    const previousFilename = `/rule1-${"22".repeat(32)}.sqlite3`;
    const replacementFilename = `/rule1-${SHA}.sqlite3`;
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const { filenames, pool } = opfsPool([previousFilename]);
    pool.importDb.mockImplementationOnce(async (filename: string, imported: ArrayBuffer) => {
      expect(filenames).toContain(previousFilename);
      expect(pool.unlink).not.toHaveBeenCalledWith(previousFilename);
      filenames.push(filename);
      return imported.byteLength;
    });
    const { sqlite, databases } = sqliteMock(async () => pool);
    const fetchMock = vi.fn().mockResolvedValueOnce(response(manifest)).mockResolvedValueOnce(response(bytes));

    const runtime = await initializeRule1Database(sqlite, urls, {
      fetch: fetchMock as unknown as typeof fetch,
      subtle: { digest: vi.fn(async () => digest(SHA)) } as unknown as SubtleCrypto,
    });

    expect(pool.importDb).toHaveBeenCalledWith(replacementFilename, bytes);
    expect(databases.find((database) => database.filename === previousFilename)?.close).toHaveBeenCalledOnce();
    expect(pool.unlink).toHaveBeenCalledWith(previousFilename);
    expect(filenames).toEqual([replacementFilename]);
    expect(runtime.storage).toBe("opfs");
  });

  it("keeps serving the previous verified catalogue when a replacement download fails", async () => {
    const previousFilename = `/rule1-${"22".repeat(32)}.sqlite3`;
    const { filenames, pool } = opfsPool([previousFilename]);
    const { sqlite, databases } = sqliteMock(async () => pool);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(manifest))
      .mockResolvedValueOnce({ ok: false, status: 503 } as Response);

    const runtime = await initializeRule1Database(sqlite, urls, {
      fetch: fetchMock as unknown as typeof fetch,
      subtle: { digest: vi.fn() } as unknown as SubtleCrypto,
    });

    expect(pool.importDb).not.toHaveBeenCalled();
    expect(pool.unlink).not.toHaveBeenCalledWith(previousFilename);
    expect(filenames).toEqual([previousFilename]);
    expect(databases.find((database) => database.filename === previousFilename)?.close).not.toHaveBeenCalled();
    expect(runtime.storage).toBe("opfs");
    await expect(runtime.executor.all("select 1")).resolves.toEqual([{ value: "ok" }]);
  });

  it("keeps serving the previous verified catalogue when replacement import fails", async () => {
    const previousFilename = `/rule1-${"22".repeat(32)}.sqlite3`;
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const { filenames, pool } = opfsPool([previousFilename]);
    pool.importDb.mockRejectedValueOnce(new Error("OPFS write failed"));
    const { sqlite } = sqliteMock(async () => pool);
    const fetchMock = vi.fn().mockResolvedValueOnce(response(manifest)).mockResolvedValueOnce(response(bytes));

    const runtime = await initializeRule1Database(sqlite, urls, {
      fetch: fetchMock as unknown as typeof fetch,
      subtle: { digest: vi.fn(async () => digest(SHA)) } as unknown as SubtleCrypto,
    });

    expect(pool.unlink).not.toHaveBeenCalledWith(previousFilename);
    expect(filenames).toEqual([previousFilename]);
    expect(runtime.storage).toBe("opfs");
    await expect(runtime.executor.all("select 1")).resolves.toEqual([{ value: "ok" }]);
  });

  it.each([
    { scenario: "schema 6 after a download failure", failure: "download" },
    { scenario: "schema 6 after an import failure", failure: "import" },
    { scenario: "schema 7 after a successful upgrade", failure: null },
  ])("reads $scenario", async ({ failure }) => {
    const previousFilename = `/rule1-${"22".repeat(32)}.sqlite3`;
    const { pool } = opfsPool([previousFilename]);
    if (failure === "import") pool.importDb.mockRejectedValueOnce(new Error("OPFS write failed"));

    const september = "ISM-OSCAL-2026.09.4";
    const label = "December 2026 (provisional)";
    const schema = readFileSync(new URL("../../../../../ingestion/schema.sql", import.meta.url), "utf8");
    const septemberRows = `
      INSERT INTO frameworks VALUES ('ism','ISM','ISM','ASD','https://example.com',NULL,NULL);
      INSERT INTO catalog_versions VALUES ('ism','${september}','2026-09-01',NULL,0,NULL);
      INSERT INTO control_history
        (framework, control_id, catalog_version, commit_date, statement, change_type, control_class, source, ordinal)
        VALUES ('ism','ism-1504','${september}','2026-09-01','September statement','new','ISM-control','source',0);
      INSERT INTO term_history VALUES ('example','ism','Example','${september}','2026-09-01','Definition','new',0);
      INSERT INTO annotations VALUES ('ism','ism-1504','${september}',NULL,'v1','test','September annotation','','[]','[]','2026-09-01');
    `;
    const previous = new DatabaseSync(":memory:");
    previous.exec(schema);
    previous.exec(septemberRows);
    const upgraded = failure === null;
    const replacement = upgraded ? new DatabaseSync(":memory:") : null;
    previous.exec("ALTER TABLE catalog_versions DROP COLUMN provisional_label; PRAGMA user_version = 6;");
    if (replacement) {
      replacement.exec(schema);
      replacement.exec(septemberRows);
      replacement.exec(`
        INSERT INTO catalog_versions VALUES ('ism','2026-12','2026-12-01',NULL,1,'${label}');
        INSERT INTO control_history
          (framework, control_id, catalog_version, commit_date, statement, change_type, control_class, source, ordinal)
          VALUES ('ism','ism-1504','2026-12','2026-12-01','December statement','modified','ISM-control','source',0);
      `);
    }
    const { sqlite } = sqliteMock(async () => pool);
    sqlite.oo1.DB = class {
      private readonly db: DatabaseSync;
      constructor(filename: string) {
        if (filename === previousFilename) this.db = previous;
        else if (replacement && filename === `/rule1-${SHA}.sqlite3`) this.db = replacement;
        else throw new Error(`Unexpected database: ${filename}`);
      }
      selectValue(sql: string) {
        return Object.values(this.db.prepare(sql).get() ?? {})[0];
      }
      selectObjects(sql: string, bind: readonly (string | number | null)[] = []) {
        return this.db.prepare(sql).all(...bind);
      }
      close() {}
    } as unknown as typeof sqlite.oo1.DB;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(manifest))
      .mockResolvedValueOnce(failure === "download" ? { ok: false, status: 503 } : response(new ArrayBuffer(3)));

    try {
      const { executor, storage } = await initializeRule1Database(sqlite, urls, {
        fetch: fetchMock as unknown as typeof fetch,
        subtle: { digest: vi.fn(async () => digest(SHA)) } as unknown as SubtleCrypto,
      });
      expect(storage).toBe("opfs");
      expect(pool.getFileNames()).toEqual([upgraded ? `/rule1-${SHA}.sqlite3` : previousFilename]);
      const framework = { framework: "ism" };
      const control = { ...framework, id: "ism-1504" };
      const edition = upgraded ? { provisionalLabel: label } : {};
      await expect(dispatchRule1Query(executor, "stats", framework)).resolves.toMatchObject({
        version: upgraded ? "2026-12" : september,
        controls: 1,
        ...edition,
      });
      await expect(dispatchRule1Query(executor, "versions", framework)).resolves.toEqual([
        { version: september, date: "2026-09-01" },
        ...(upgraded ? [{ version: "2026-12", date: "2026-12-01", ...edition }] : []),
      ]);
      await expect(dispatchRule1Query(executor, "control", control)).resolves.toMatchObject({
        latest: { statement: upgraded ? "December statement" : "September statement", ...edition },
        annotation: upgraded ? null : { ai_view: "September annotation" },
      });
      await expect(dispatchRule1Query(executor, "controlHistory", control)).resolves.toMatchObject([
        ...(upgraded ? [{ statement: "December statement", ...edition }] : []),
        { statement: "September statement" },
      ]);
      await expect(dispatchRule1Query(executor, "terms", framework)).resolves.toMatchObject({ total: 1 });
    } finally {
      previous.close();
      replacement?.close();
    }
  });

  it("rejects an invalid imported replacement without retiring the previous catalogue", async () => {
    const previousFilename = `/rule1-${"22".repeat(32)}.sqlite3`;
    const replacementFilename = `/rule1-${SHA}.sqlite3`;
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const { filenames, pool } = opfsPool([previousFilename]);
    const { sqlite, databases } = sqliteMock(
      async () => pool,
      (filename) => (filename === replacementFilename ? "database disk image is malformed" : "ok"),
    );
    const fetchMock = vi.fn().mockResolvedValueOnce(response(manifest)).mockResolvedValueOnce(response(bytes));

    const runtime = await initializeRule1Database(sqlite, urls, {
      fetch: fetchMock as unknown as typeof fetch,
      subtle: { digest: vi.fn(async () => digest(SHA)) } as unknown as SubtleCrypto,
    });

    expect(databases.find((database) => database.filename === replacementFilename)?.close).toHaveBeenCalledOnce();
    expect(pool.unlink).toHaveBeenCalledWith(replacementFilename);
    expect(pool.unlink).not.toHaveBeenCalledWith(previousFilename);
    expect(filenames).toEqual([previousFilename]);
    expect(runtime.storage).toBe("opfs");
  });

  it("downloads, verifies, and deserializes read-only when OPFS is unavailable", async () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const { sqlite, deserialize } = sqliteMock(async () => {
      throw new Error("OPFS unavailable");
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(response(manifest)).mockResolvedValueOnce(response(bytes));
    const subtle = { digest: vi.fn(async () => digest(SHA)) } as unknown as SubtleCrypto;

    const runtime = await initializeRule1Database(sqlite, urls, {
      fetch: fetchMock as unknown as typeof fetch,
      subtle,
    });

    expect(runtime.storage).toBe("memory");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(deserialize).toHaveBeenCalledWith(7, "main", 99, 3, 3, 5);
    runtime.close();
  });

  it.each([
    { label: "matching Content-Length", headers: { "content-length": "3" } },
    { label: "compressed Content-Length", headers: { "content-length": "1", "content-encoding": "gzip" } },
    { label: "missing Content-Length", headers: {} },
    { label: "invalid Content-Length", headers: { "content-length": "invalid" } },
    { label: "oversized Content-Length", headers: { "content-length": "100" } },
  ])("reports decoded database progress against the manifest with $label", async ({ headers }) => {
    const bytes = new Uint8Array([1, 2, 3]);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 2));
        controller.enqueue(bytes.slice(2));
        controller.close();
      },
    });
    const { sqlite } = sqliteMock(async () => {
      throw new Error("OPFS unavailable");
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(manifest))
      .mockResolvedValueOnce(new Response(stream, { headers }));
    const progress: DatabaseLoadProgress[] = [];

    await initializeRule1Database(
      sqlite,
      urls,
      {
        fetch: fetchMock as unknown as typeof fetch,
        subtle: { digest: vi.fn(async () => digest(SHA)) } as unknown as SubtleCrypto,
      },
      (event) => progress.push(event),
    );

    expect(progress).toEqual([
      { stage: "downloading", receivedBytes: 0, totalBytes: 3 },
      { stage: "downloading", receivedBytes: 2, totalBytes: 3 },
      { stage: "downloading", receivedBytes: 3, totalBytes: 3 },
      { stage: "verifying" },
      { stage: "opening" },
    ]);
  });

  it("uses the manifest total when Content-Length is absent", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const { sqlite } = sqliteMock(async () => {
      throw new Error("OPFS unavailable");
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(response(manifest)).mockResolvedValueOnce(new Response(bytes));
    const progress: DatabaseLoadProgress[] = [];

    await initializeRule1Database(
      sqlite,
      urls,
      {
        fetch: fetchMock as unknown as typeof fetch,
        subtle: { digest: vi.fn(async () => digest(SHA)) } as unknown as SubtleCrypto,
      },
      (event) => progress.push(event),
    );

    expect(progress[0]).toEqual({ stage: "downloading", receivedBytes: 0, totalBytes: 3 });
    expect(progress).toContainEqual({ stage: "downloading", receivedBytes: 3, totalBytes: 3 });
  });
});
