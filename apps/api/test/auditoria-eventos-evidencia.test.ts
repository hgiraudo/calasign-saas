// Auditoría, fase 2 (F2-27 y F2-28, decisión D-12): dos cambios que afectan lo que se firma y no dejaban rastro en la
// evidencia del sobre. Quitar un adjunto (la línea de tiempo decía que el firmante subió un archivo con hash X y el
// PDF final no lo traía) y borrar el certificado de la organización que sellaba un sobre ya enviado (se completaba
// sin el sello elegido y nada decía por qué). App real sobre PGlite.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-auditoria-eventos-evidencia-"));
delete process.env.DATABASE_URL;

type Db = Awaited<ReturnType<(typeof import("../src/infra/db"))["createDb"]>>;
type App = Awaited<ReturnType<(typeof import("../src/app"))["buildApp"]>>;
let db: Db;
let app: App;
let tenant = "";
let owner = "";
const KEY = "cs_test_auditoria_eventos_evidencia";
const auth = { authorization: `Bearer ${KEY}` };

beforeAll(async () => {
  const { createDb, migrate } = await import("../src/infra/db");
  const { createBlobStore } = await import("../src/infra/storage");
  const { buildApp } = await import("../src/app");
  const { uuidv7, sha256Hex } = await import("../src/lib/util");
  db = await createDb();
  await migrate(db);
  tenant = uuidv7();
  owner = uuidv7();
  await db.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, 'T')`, [tenant, `t-${tenant.slice(-8)}`]);
  await db.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Ana', 'x')`, [owner, `ana-${owner.slice(-8)}@x.test`]);
  await db.query(`INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`, [tenant, owner]);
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

const events = (envelope: string, type: string) =>
  db.query<{ data: Record<string, unknown>; actor_type: string }>(
    `SELECT data, actor_type FROM envelope_events WHERE envelope_id = $1 AND type = $2 ORDER BY seq`,
    [envelope, type],
  );

describe("F2-28: quitar un adjunto deja un evento", () => {
  it("recipient.attachment_removed con el campo, el nombre y el hash del archivo que se quitó", async () => {
    const { randomToken, sha256Hex, uuidv7 } = await import("../src/lib/util");
    const envelope = uuidv7();
    await db.query(`INSERT INTO envelopes (id, tenant_id, subject, status, sent_at) VALUES ($1, $2, 'Contrato', 'sent', now())`, [envelope, tenant]);
    const original = uuidv7();
    await db.query(
      `INSERT INTO files (id, tenant_id, kind, storage_key, content_type, size_bytes, sha256) VALUES ($1,$2,'original',$3,'application/pdf',3,$4)`,
      [original, tenant, `t/${original}.pdf`, sha256Hex("pdf")],
    );
    const doc = uuidv7();
    await db.query(
      `INSERT INTO documents (id, tenant_id, envelope_id, position, name, file_id, page_count, pages) VALUES ($1,$2,$3,0,'c.pdf',$4,1,$5)`,
      [doc, tenant, envelope, original, JSON.stringify([{ width: 600, height: 800 }])],
    );
    const token = randomToken();
    const recipient = uuidv7();
    await db.query(
      `INSERT INTO recipients (id, tenant_id, envelope_id, role, routing_order, name, email, status, access_token_hash, sent_at, consented_at)
       VALUES ($1,$2,$3,'signer',1,'Beto','beto@x.test','viewed',$4, now(), now())`,
      [recipient, tenant, envelope, sha256Hex(token)],
    );
    const attachment = uuidv7();
    const hash = sha256Hex("dni");
    await db.query(
      `INSERT INTO files (id, tenant_id, kind, storage_key, content_type, size_bytes, sha256) VALUES ($1,$2,'attachment',$3,'image/png',3,$4)`,
      [attachment, tenant, `t/${attachment}.png`, hash],
    );
    const field = uuidv7();
    await db.query(
      `INSERT INTO fields (id, tenant_id, envelope_id, document_id, recipient_id, type, page, x, y, width, height, required, attachment_file_id, value, filled_at)
       VALUES ($1,$2,$3,$4,$5,'attachment',1,0.1,0.1,0.3,0.05,false,$6,'dni.png', now())`,
      [field, tenant, envelope, doc, recipient, attachment],
    );

    const r = await app.inject({ method: "DELETE", url: `/v1/signing/${token}/fields/${field}/attachment` });
    expect(r.statusCode).toBe(200);
    const removed = await events(envelope, "recipient.attachment_removed");
    expect(removed).toHaveLength(1);
    expect(removed[0].actor_type).toBe("recipient");
    expect(removed[0].data).toMatchObject({ fieldId: field, name: "dni.png", sha256: hash });

    // Quitar otra vez (ya no hay adjunto) no agrega un segundo evento.
    expect((await app.inject({ method: "DELETE", url: `/v1/signing/${token}/fields/${field}/attachment` })).statusCode).toBe(200);
    expect(await events(envelope, "recipient.attachment_removed")).toHaveLength(1);
  });
});

describe("F2-27: borrar el certificado que sellaba un sobre enviado deja un evento en ese sobre", () => {
  it("envelope.seal_options_updated con el motivo en cada sobre enviado; los borradores no llevan evento", async () => {
    const { sha256Hex, uuidv7 } = await import("../src/lib/util");
    const cert = uuidv7();
    await db.query(
      `INSERT INTO tenant_certificates (id, tenant_id, name, subject, issuer, serial_number, not_before, not_after, sha256, key_algorithm, chain_pem, key_wrap_method, created_by)
       VALUES ($1,$2,'Sello ACME','CN=acme','CN=acme','01', now() - interval '1 day', now() + interval '1 year', $3, 'RSA', 'x', 'local', $4)`,
      [cert, tenant, sha256Hex(cert), owner],
    );
    const sentEnv = uuidv7();
    const draft = uuidv7();
    await db.query(
      `INSERT INTO envelopes (id, tenant_id, subject, status, sent_at, company_seal_certificate_id) VALUES ($1,$2,'Enviado','sent', now(), $4), ($3,$2,'Borrador','draft', NULL, $4)`,
      [sentEnv, tenant, draft, cert],
    );

    const r = await app.inject({ method: "DELETE", url: `/v1/certificates/${cert}`, headers: auth });
    expect(r.statusCode).toBe(204);
    const rows = await db.query<{ id: string; company_seal_certificate_id: string | null }>(
      `SELECT id, company_seal_certificate_id FROM envelopes WHERE id IN ($1, $2)`,
      [sentEnv, draft],
    );
    expect(rows.every((x) => x.company_seal_certificate_id === null)).toBe(true);
    const ev = await events(sentEnv, "envelope.seal_options_updated");
    expect(ev).toHaveLength(1);
    expect(ev[0].data).toMatchObject({
      companySealCertificateId: null,
      reason: "certificate_deleted",
      certificateId: cert,
      certificateName: "Sello ACME",
    });
    expect(await events(draft, "envelope.seal_options_updated")).toHaveLength(0);
  });
});
