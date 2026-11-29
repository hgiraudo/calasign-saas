// Auditoría, fase 2 (F2-78): reenviar la copia final tiene la misma espera y el mismo tope diario que un recordatorio
// manual. Antes cada llamada encolaba un aviso (correo, WhatsApp con costo, Telegram) sin límite. App real sobre PGlite.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-auditoria-topes-"));
delete process.env.DATABASE_URL;

type Db = Awaited<ReturnType<(typeof import("../src/infra/db"))["createDb"]>>;
type App = Awaited<ReturnType<(typeof import("../src/app"))["buildApp"]>>;
let db: Db;
let app: App;
let tenant = "";
const KEY = "cs_test_auditoria_topes_key";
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

/** Sobre completado con dos destinatarios con correo. */
async function completed() {
  const { randomToken, sha256Hex, uuidv7, encrypt } = await import("../src/lib/util");
  const envelope = uuidv7();
  await db.query(`INSERT INTO envelopes (id, tenant_id, subject, status, completed_at) VALUES ($1, $2, 'Contrato', 'completed', now())`, [
    envelope,
    tenant,
  ]);
  const recipients: string[] = [];
  for (const name of ["Ana", "Beto"]) {
    const id = uuidv7();
    const token = randomToken();
    await db.query(
      `INSERT INTO recipients (id, tenant_id, envelope_id, role, name, email, status, access_token_hash, access_token_enc) VALUES ($1,$2,$3,'signer',$4,$5,'completed',$6,$7)`,
      [id, tenant, envelope, name, `${name.toLowerCase()}@x.test`, sha256Hex(token), encrypt(token)],
    );
    recipients.push(id);
  }
  return { envelope, ana: recipients[0], beto: recipients[1] };
}
const resend = (envelope: string, recipient: string) =>
  app.inject({ method: "POST", url: `/v1/envelopes/${envelope}/recipients/${recipient}/resend-copy`, headers: auth });
const resentEvents = async (envelope: string) =>
  (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM envelope_events WHERE envelope_id = $1 AND type = 'envelope.copy_resent'`, [
    envelope,
  ]))!.n;
const pendingNotifies = async (envelope: string) =>
  (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE queue = 'notify' AND payload->>'envelopeId' = $1`, [envelope]))!.n;

describe("reenviar la copia final", () => {
  it("una vez cada 10 minutos por destinatario; otro destinatario no espera", async () => {
    const s = await completed();
    expect((await resend(s.envelope, s.ana)).statusCode).toBe(200);
    const again = await resend(s.envelope, s.ana);
    expect(again.statusCode).toBe(429);
    expect(again.json().error.code).toBe("copy_resent_recently");
    expect((await resend(s.envelope, s.beto)).statusCode).toBe(200);
    // El rechazado no encoló un aviso ni sumó un evento.
    expect(await resentEvents(s.envelope)).toBe(2);
    expect(await pendingNotifies(s.envelope)).toBe(2);
  });

  it("tope diario por destinatario (el de los recordatorios manuales)", async () => {
    const { config } = await import("../src/config");
    const s = await completed();
    for (let i = 0; i < config.reminders.manualMaxPerDay; i++) {
      expect((await resend(s.envelope, s.ana)).statusCode, `reenvío ${i + 1}`).toBe(200);
      // Pasada la espera de 10 minutos.
      // La evidencia es append-only en la base (0072): correrla en el tiempo en una prueba pide el permiso de mantenimiento.
      await db.tx(async (t) => {
        await t.query(`SELECT set_config('calasign.allow_evidence_write', 'on', true)`);
        await t.query(
          `UPDATE envelope_events SET occurred_at = occurred_at - interval '11 minutes' WHERE envelope_id = $1 AND type = 'envelope.copy_resent'`,
          [s.envelope],
        );
      });
    }
    const over = await resend(s.envelope, s.ana);
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("copy_resend_daily_limit");
  });
});

describe("marca blanca: topes por organización (F2-80)", () => {
  it("dominios de correo: el que pasa el tope se rechaza sin generar otra clave", async () => {
    const { MAX_EMAIL_DOMAINS } = await import("../src/modules/white-label/routes");
    const add = (i: number) =>
      app.inject({ method: "POST", url: "/v1/settings/email-domains", headers: auth, payload: { domain: `correo${i}.cliente-topes.test` } });
    for (let i = 0; i < MAX_EMAIL_DOMAINS; i++) expect((await add(i)).statusCode, `dominio ${i + 1}`).toBe(201);
    const over = await add(MAX_EMAIL_DOMAINS);
    expect(over.statusCode).toBe(400);
    expect(over.json().error.code).toBe("too_many_email_domains");
    // Repetir uno que ya está no cuenta como alta.
    expect((await add(0)).statusCode).toBeLessThan(300);
  }, 120_000);

  it("sub-marcas: la que pasa el tope se rechaza", async () => {
    const { MAX_BRANDS } = await import("../src/modules/white-label/routes");
    const create = (name: string) => app.inject({ method: "POST", url: "/v1/settings/brands", headers: auth, payload: { name } });
    expect((await create("Primera")).statusCode).toBe(201);
    await db.query(
      `INSERT INTO brands (id, tenant_id, name, slug, config)
       SELECT gen_random_uuid(), $1, 'Marca ' || i, 'marca-topes-' || i, '{}'::jsonb FROM generate_series(1, $2::int) i`,
      [tenant, MAX_BRANDS - 1],
    );
    const over = await create("Una más");
    expect(over.statusCode).toBe(400);
    expect(over.json().error.code).toBe("too_many_brands");
  });
});

describe("correcciones de un sobre enviado: tope diario (F2-78)", () => {
  it("cada corrección de contacto reenvía la invitación: pasado el tope, 429 y nada cambia", async () => {
    const { MAX_CORRECTIONS_PER_DAY } = await import("../src/modules/experience");
    const { randomToken, sha256Hex, uuidv7, encrypt } = await import("../src/lib/util");
    const envelope = uuidv7();
    const recipient = uuidv7();
    const token = randomToken();
    await db.query(`INSERT INTO envelopes (id, tenant_id, subject, status) VALUES ($1, $2, 'Contrato', 'sent')`, [envelope, tenant]);
    await db.query(
      `INSERT INTO recipients (id, tenant_id, envelope_id, role, name, email, status, access_token_hash, access_token_enc) VALUES ($1,$2,$3,'approver','Ana','ana0@x.test','sent',$4,$5)`,
      [recipient, tenant, envelope, sha256Hex(token), encrypt(token)],
    );
    const correct = (i: number) =>
      app.inject({
        method: "POST",
        url: `/v1/envelopes/${envelope}/corrections`,
        headers: auth,
        payload: { updateRecipients: [{ id: recipient, email: `ana${i}@x.test` }] },
      });
    for (let i = 1; i <= MAX_CORRECTIONS_PER_DAY; i++) expect((await correct(i)).statusCode, `corrección ${i}`).toBe(200);
    const over = await correct(MAX_CORRECTIONS_PER_DAY + 1);
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("corrections_daily_limit");
    expect((await db.one<{ email: string }>(`SELECT email FROM recipients WHERE id = $1`, [recipient]))?.email).toBe(
      `ana${MAX_CORRECTIONS_PER_DAY}@x.test`,
    );
  }, 120_000);
});

describe("/mcp: la credencial se mira antes de leer el cuerpo (F2-71)", () => {
  it("sin credencial válida, 401 sin parsear el cuerpo (antes se leían y parseaban hasta 14,7 MB)", async () => {
    const post = (headers: Record<string, string>) =>
      app.inject({ method: "POST", url: "/mcp", headers: { "content-type": "application/json", ...headers }, payload: "{esto no es JSON" });
    // Un cuerpo que no es JSON delata el orden: si se parseara antes de autenticar, sería un 400.
    expect((await post({})).statusCode).toBe(401);
    expect((await post({ authorization: "Bearer cs_test_no_existe" })).statusCode).toBe(401);
    // Con credencial válida, el cuerpo inválido sí es un 400.
    expect((await post(auth)).statusCode).toBe(400);
  });
});
