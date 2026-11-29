// Auditoría, fase 2 (F2-19): si el correo de una invitación no sale, la invitación igual queda creada y auditada, y la
// respuesta trae el link para compartirlo a mano. Antes la ruta daba 500 después de revocar la invitación anterior y
// crear la nueva: el link viejo ya no servía, nadie tenía el nuevo y no quedaba auditoría. App real sobre PGlite.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-auditoria-invitacion-"));
delete process.env.DATABASE_URL;

let failMail = false;
vi.mock("../src/notifications/channels", async (orig) => ({
  ...(await orig<typeof import("../src/notifications/channels")>()),
  deliver: vi.fn(async () => {
    if (failMail) throw new Error("SMTP caído");
    return { provider: "smtp", messageId: "id-1" };
  }),
}));

type Db = Awaited<ReturnType<(typeof import("../src/infra/db"))["createDb"]>>;
type App = Awaited<ReturnType<(typeof import("../src/app"))["buildApp"]>>;
let db: Db;
let app: App;
let tenant = "";
const KEY = "cs_test_auditoria_invitacion_key";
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

describe("invitar a un miembro cuando el correo falla", () => {
  it("201 con el link y emailSent: false; la invitación queda vigente y auditada", async () => {
    const invite = () => app.inject({ method: "POST", url: "/v1/invitations", headers: auth, payload: { email: "nueva@x.test", role: "member" } });
    const first = await invite();
    expect(first.statusCode).toBe(201);
    expect(first.json().emailSent).toBe(true);

    failMail = true;
    const second = await invite();
    failMail = false;
    expect(second.statusCode).toBe(201);
    expect(second.json().emailSent).toBe(false);
    expect(second.json().acceptUrl).toMatch(/\/invite\//);
    const live = await db.query<{ id: string }>(
      `SELECT id FROM invitations WHERE tenant_id = $1 AND lower(email) = 'nueva@x.test' AND revoked_at IS NULL AND accepted_at IS NULL`,
      [tenant],
    );
    expect(live.map((r) => r.id)).toEqual([second.json().invitation.id]);
    const audited = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM account_audit_log WHERE tenant_id = $1 AND action = 'member.invited' AND target_id = $2`,
      [tenant, second.json().invitation.id],
    );
    expect(audited?.n).toBe(1);
  });
});
