// Auditoría, fase 2 (F2-33, decisión D-13): la pasada de archivos huérfanos pregunta por file_id en cinco tablas que no
// tenían índice en esa columna, y corre en cada barrido. La migración 0129 los crea.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-auditoria-indices-"));
delete process.env.DATABASE_URL;

it("F2-33: cada tabla que referencia un archivo tiene índice por file_id", async () => {
  const { createDb, migrate } = await import("../src/infra/db");
  const db = await createDb();
  await migrate(db);
  const rows = await db.query<{ tablename: string; indexdef: string }>(
    `SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexdef ~ '\\(file_id\\)'`,
  );
  expect(rows.map((r) => r.tablename).sort()).toEqual(
    expect.arrayContaining(["agreements", "documents", "identity_captures", "negotiations", "template_documents"]),
  );
  await db.close();
}, 120_000);
