// Auditoría, fase 2 (F2-26, decisión D-12): un sobre cuya finalización falló definitivamente se puede anular. Antes
// quedaba en 'finalizing' para siempre: la anulación respondía 409, no vence ni se borra, y la retención nunca purgaba
// sus archivos. Mientras la finalización sigue en curso (o se reintentó) no se anula. App real sobre PGlite.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-auditoria-anular-finalizing-"));
delete process.env.DATABASE_URL;

type Db = Awaited<ReturnType<(typeof import("../src/infra/db"))["createDb"]>>;
type App = Awaited<ReturnType<(typeof import("../src/app"))["buildApp"]>>;
let db: Db;
let app: App;
let tenant = "";
const KEY = "cs_test_auditoria_anular_finalizing";
const auth = { authorization: `Bearer ${KEY}` };

beforeAll(async () => {
  const { createDb, migrate } = await import("../src/infra/db");
  const { createBlobStore } = await import("../src/infra/storage");
  const { buildApp } = await import("../src/app");
  const { uuidv7, sha256Hex } = await import("../src/lib/util");
  db = await createDb();
  await migrate(db);
  tenant = uuidv7();
  await db.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, 'T')`, [tenant, `t-${tenant.slice(-8)}`]);
  await db.query(`INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash) VALUES ($1, $2, 'k', 'cs_test', $3)`, [
    uuidv7(),
    tenant,
    sha256Hex(KEY),
  ]);
  app = await buildApp({ db, blobs: createBlobStore(), logger: false });
  await app.ready();
}, 120_000);
afterAll(async () => {
  await app?.close();
  await db?.close();
});

/** Sobre en 'finalizing' con dos firmantes que ya firmaron, y los eventos de finalización que se pidan. */
async function finalizing(events: string[]) {
  const { randomToken, sha256Hex, uuidv7, encrypt } = await import("../src/lib/util");
  const { appendEvent, SYSTEM } = await import("../src/infra/evidence");
  const envelope = uuidv7();
  await db.query(`INSERT INTO envelopes (id, tenant_id, subject, status) VALUES ($1, $2, 'Contrato', 'finalizing')`, [envelope, tenant]);
  for (const name of ["Ana", "Beto"]) {
    const token = randomToken();
    await db.query(
      `INSERT INTO recipients (id, tenant_id, envelope_id, role, name, email, status, signed_at, access_token_hash, access_token_enc) VALUES ($1,$2,$3,'signer',$4,$5,'signed',now(),$6,$7)`,
      [uuidv7(), tenant, envelope, name, `${name.toLowerCase()}@x.test`, sha256Hex(token), encrypt(token)],
    );
  }
  for (const type of events) await appendEvent(db, { tenantId: tenant, envelopeId: envelope, type, actor: SYSTEM });
  return envelope;
}
const voidIt = (envelope: string) =>
  app.inject({ method: "POST", url: `/v1/envelopes/${envelope}/void`, headers: auth, payload: { reason: "El PDF no se puede sellar" } });
const status = async (envelope: string) => (await db.one<{ status: string }>(`SELECT status FROM envelopes WHERE id = $1`, [envelope]))!.status;

describe("anular un sobre trabado en finalizing", () => {
  it("F2-26: con la finalización fallida y sin job en curso, se anula y se avisa a quienes ya firmaron", async () => {
    const envelope = await finalizing(["envelope.finalizing", "envelope.finalize_failed"]);
    const r = await voidIt(envelope);
    expect(r.statusCode).toBe(200);
    expect(r.json().envelope.status).toBe("voided");
    const ev = await db.one<{ data: Record<string, unknown> }>(
      `SELECT data FROM envelope_events WHERE envelope_id = $1 AND type = 'envelope.voided'`,
      [envelope],
    );
    expect(ev!.data).toMatchObject({ reason: "El PDF no se puede sellar", previousStatus: "finalizing" });
    const jobs = await db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM jobs WHERE queue = 'notify' AND payload->>'envelopeId' = $1 AND payload->>'kind' = 'voided'`,
      [envelope],
    );
    expect(jobs).toHaveLength(2);
    expect(jobs.every((j) => j.payload.afterSigning === true)).toBe(true);
  });

  it("sin un fallo registrado (la finalización está en curso) no se anula", async () => {
    const envelope = await finalizing(["envelope.finalizing"]);
    const r = await voidIt(envelope);
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("finalize_in_progress");
    expect(await status(envelope)).toBe("finalizing");
  });

  it("si después del fallo se reintentó (evento o job pendiente), tampoco", async () => {
    const retried = await finalizing(["envelope.finalizing", "envelope.finalize_failed", "envelope.finalize_retried"]);
    expect((await voidIt(retried)).statusCode).toBe(409);

    const queued = await finalizing(["envelope.finalizing", "envelope.finalize_failed"]);
    await db.query(`INSERT INTO jobs (queue, payload) VALUES ('finalize', $1)`, [JSON.stringify({ envelopeId: queued, tenantId: tenant })]);
    const r = await voidIt(queued);
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("finalize_in_progress");
    expect(await status(queued)).toBe("finalizing");
  });

  it("el aviso a quien ya firmó no le dice que «ya no hace falta firmar»", async () => {
    const { render } = await import("../src/notifications/templates");
    const vars = { recipientName: "Ana", senderName: "Carla", organizationName: "T", subject: "Contrato", reason: "x" };
    for (const locale of ["es", "pt-BR", "en"]) {
      const pending = render("voided", locale, vars).text;
      const signed = render("voided", locale, { ...vars, alreadySigned: true }).text;
      expect(signed).not.toBe(pending);
      expect(signed).not.toMatch(/necesario que lo firmes|necessário assiná-lo|no longer need to sign/);
    }
  });
});
