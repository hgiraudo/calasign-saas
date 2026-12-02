// Auditoría, fase 2 (F2-57, decisión D-15): una organización con webhooks lentos ocupaba todos los lugares del worker
// y las entregas de las demás (y los trabajos de igual prioridad) esperaban detrás de su atraso. La toma de trabajos
// tiene ahora un cupo de trabajos de la cola "webhook" en curso por organización. Worker real sobre PGlite.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-auditoria-cupo-webhooks-"));
delete process.env.DATABASE_URL;

const until = async (cond: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timeout esperando la condición");
    await new Promise((r) => setTimeout(r, 20));
  }
};

const A = "0193a000-0000-7000-8000-00000000000a";
const B = "0193a000-0000-7000-8000-00000000000b";

describe("F2-57: cupo de webhooks en curso por organización", () => {
  it("con un atraso de entregas lentas de una organización, las de otra y los demás trabajos se toman igual", async () => {
    const { createDb, migrate } = await import("../src/infra/db");
    const { enqueue, startWorker } = await import("../src/infra/queue");
    const db = await createDb();
    await migrate(db);
    await db.query(`DELETE FROM jobs`);

    // 12 entregas de A (más que los candidatos que mira cada toma), encoladas antes que todo lo demás.
    for (let i = 0; i < 12; i++) await enqueue(db, "webhook", { kind: "deliver", deliveryId: `a${i}`, tenantId: A });
    await enqueue(db, "webhook", { kind: "deliver", deliveryId: "b0", tenantId: B });
    await enqueue(db, "platform", { kind: "otro" });

    // Las entregas de A quedan colgadas (un receptor que acepta la conexión y no responde) hasta que el test las suelta.
    const hanging: (() => void)[] = [];
    const ran: string[] = [];
    let runningA = 0;
    let maxRunningA = 0;
    const worker = startWorker(db, {
      handlers: {
        webhook: async (p: { deliveryId: string; tenantId: string }) => {
          if (p.tenantId !== A) return void ran.push(p.deliveryId);
          maxRunningA = Math.max(maxRunningA, ++runningA);
          await new Promise<void>((r) => hanging.push(r));
          runningA--;
          ran.push(p.deliveryId);
        },
        platform: async () => void ran.push("platform"),
      } as any,
      concurrency: 4,
      claimCandidates: 5,
      pollMs: 20,
      log: { info() {}, error() {} },
    });
    try {
      await until(() => ran.includes("b0") && ran.includes("platform"));
      // Mientras tanto A no pasó de su cupo (2 por defecto) y sigue con atraso.
      expect(maxRunningA).toBe(2);
      expect(ran.filter((x) => x.startsWith("a"))).toHaveLength(0);

      // Al soltarlas, el atraso de A se procesa entero, siempre de a dos como mucho.
      const drain = setInterval(() => hanging.splice(0).forEach((r) => r()), 10);
      try {
        await until(() => ran.filter((x) => x.startsWith("a")).length === 12, 30_000);
      } finally {
        clearInterval(drain);
      }
      expect(maxRunningA).toBe(2);
    } finally {
      hanging.splice(0).forEach((r) => r());
      await worker.stop();
      await db.close();
    }
  }, 180_000);

  it("sin cupo (0) se comporta como antes: una organización puede usar todos los lugares", async () => {
    const { createDb, migrate } = await import("../src/infra/db");
    const { enqueue, startWorker } = await import("../src/infra/queue");
    const db = await createDb();
    await migrate(db);
    await db.query(`DELETE FROM jobs`);
    for (let i = 0; i < 6; i++) await enqueue(db, "webhook", { kind: "deliver", deliveryId: `a${i}`, tenantId: A });
    const hanging: (() => void)[] = [];
    const worker = startWorker(db, {
      handlers: { webhook: () => new Promise<void>((r) => hanging.push(r)) } as any,
      concurrency: 4,
      webhookTenantCap: 0,
      pollMs: 20,
      log: { info() {}, error() {} },
    });
    try {
      await until(() => hanging.length === 4);
    } finally {
      const drain = setInterval(() => hanging.splice(0).forEach((r) => r()), 10);
      await until(async () => (await db.query(`SELECT 1 FROM jobs WHERE status <> 'done'`)).length === 0, 30_000).finally(() => clearInterval(drain));
      await worker.stop();
      await db.close();
    }
  }, 180_000);
});
