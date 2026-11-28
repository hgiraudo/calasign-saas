// Auditoría, fase 2, bloque 2 (acceso e identidad; docs/AUDIT.md §2.3). App real sobre PGlite.
//  - Desactivar la 2FA y regenerar los códigos de recuperación cuentan en el cupo de códigos de la cuenta.
//  - SCIM: el correo de un alta, un PATCH o un PUT se valida en tiempo lineal; el nombre de grupo de un PATCH, como en POST.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-bloque2-"));
delete process.env.DATABASE_URL;

type Db = Awaited<ReturnType<(typeof import("../src/infra/db"))["createDb"]>>;
type App = Awaited<ReturnType<(typeof import("../src/app"))["buildApp"]>>;
let db: Db;
let app: App;
let util: typeof import("../src/lib/util");
let totp: typeof import("../src/lib/totp");
let tenant = "";
const SCIM = "cs_scim_test_bloque2_0000000000000000000000";
const scimHeaders = { authorization: `Bearer ${SCIM}`, "content-type": "application/scim+json" };
const PW = "un-pasaje-largo-y-raro-42";

beforeAll(async () => {
  const { createDb, migrate } = await import("../src/infra/db");
  const { createBlobStore } = await import("../src/infra/storage");
  const { buildApp } = await import("../src/app");
  util = await import("../src/lib/util");
  totp = await import("../src/lib/totp");
  db = await createDb();
  await migrate(db);
  tenant = util.uuidv7();
  await db.query(`INSERT INTO tenants (id, slug, name, billing_plan) VALUES ($1, $2, 'Org', 'enterprise')`, [tenant, `t-${tenant.slice(-8)}`]);
  await db.query(`INSERT INTO sso_domains (domain, tenant_id, verification_token, verified_at) VALUES ('empresa.test', $1, 'tok', now())`, [tenant]);
  await db.query(`INSERT INTO scim_tokens (id, tenant_id, name, prefix, token_hash) VALUES ($1,$2,'idp','cs_scim_test',$3)`, [
    util.uuidv7(),
    tenant,
    util.sha256Hex(SCIM),
  ]);
  app = await buildApp({ db, blobs: createBlobStore(), logger: false });
  await app.ready();
}, 120_000);
afterAll(async () => {
  await app?.close();
  await db?.close();
});

/** Usuario propietario con 2FA activa y una sesión abierta. */
async function userWith2fa() {
  const id = util.uuidv7();
  const secret = totp.generateTotpSecret();
  await db.query(`INSERT INTO users (id, email, name, password_hash, totp_secret_enc, totp_enabled_at) VALUES ($1,$2,'Ana',$3,$4, now())`, [
    id,
    `ana-${id.slice(-8)}@empresa.test`,
    await util.hashPassword(PW),
    util.encrypt(secret),
  ]);
  await db.query(`INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1,$2,'owner')`, [tenant, id]);
  const token = util.randomToken();
  await db.query(
    `INSERT INTO sessions (token_hash, user_id, tenant_id, expires_at, auth_method, authenticated_at, remember, last_seen_at)
     VALUES ($1,$2,$3, now() + interval '14 days', 'password', now(), true, now())`,
    [util.sha256Hex(token), id, tenant],
  );
  return { id, secret, cookies: { cs_session: token } };
}
const enabled = async (userId: string) => Boolean((await db.one<any>(`SELECT totp_enabled_at FROM users WHERE id = $1`, [userId]))?.totp_enabled_at);

describe("2FA: desactivar y regenerar códigos tienen cupo de intentos por cuenta", () => {
  it("POST /v1/me/2fa/disable: después de 10 códigos incorrectos, ni el correcto pasa", async () => {
    const u = await userWith2fa();
    for (let i = 0; i < 10; i++) {
      // Cada pedido desde otra IP: el límite por IP de la ruta no es lo que frena.
      const r = await app.inject({
        method: "POST",
        url: "/v1/me/2fa/disable",
        cookies: u.cookies,
        payload: { code: "000000" },
        remoteAddress: `198.51.100.${i + 1}`,
      });
      expect(r.json().error.code).toBe("invalid_code");
    }
    const good = totp.totpAt(u.secret, totp.currentStep());
    const blocked = await app.inject({
      method: "POST",
      url: "/v1/me/2fa/disable",
      cookies: u.cookies,
      payload: { code: good },
      remoteAddress: "198.51.100.200",
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe("too_many_attempts");
    expect(await enabled(u.id)).toBe(true);
  });

  it("POST /v1/me/2fa/recovery-codes: lo mismo, y los códigos guardados no cambian", async () => {
    const u = await userWith2fa();
    await db.query(`UPDATE users SET totp_recovery_hashes = '{h1,h2}' WHERE id = $1`, [u.id]);
    for (let i = 0; i < 10; i++) {
      const r = await app.inject({
        method: "POST",
        url: "/v1/me/2fa/recovery-codes",
        cookies: u.cookies,
        payload: { code: "000000", password: PW },
        remoteAddress: `198.51.100.${i + 1}`,
      });
      expect(r.json().error.code).toBe("invalid_code");
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/v1/me/2fa/recovery-codes",
      cookies: u.cookies,
      payload: { code: totp.totpAt(u.secret, totp.currentStep()), password: PW },
      remoteAddress: "198.51.100.200",
    });
    expect(blocked.statusCode).toBe(429);
    expect((await db.one<any>(`SELECT totp_recovery_hashes FROM users WHERE id = $1`, [u.id]))!.totp_recovery_hashes).toEqual(["h1", "h2"]);
  });

  it("un código correcto vacía el cupo: los fallos anteriores no se acumulan", async () => {
    const u = await userWith2fa();
    for (let i = 0; i < 9; i++) {
      await app.inject({
        method: "POST",
        url: "/v1/me/2fa/recovery-codes",
        cookies: u.cookies,
        payload: { code: "000000", password: PW },
        remoteAddress: `198.51.100.${i + 1}`,
      });
    }
    const ok = await app.inject({
      method: "POST",
      url: "/v1/me/2fa/recovery-codes",
      cookies: u.cookies,
      payload: { code: totp.totpAt(u.secret, totp.currentStep()), password: PW },
      remoteAddress: "198.51.100.50",
    });
    expect(ok.statusCode).toBe(200);
    expect(await db.one(`SELECT 1 FROM login_attempts WHERE user_id = $1 AND scope = '2fa'`, [u.id])).toBeNull();
  });
});

describe("SCIM: validación de entradas", () => {
  it("POST /Users con un correo de 60.000 caracteres armado contra la expresión anterior: 400 en milisegundos", async () => {
    const t0 = performance.now();
    const r = await app.inject({
      method: "POST",
      url: "/scim/v2/Users",
      headers: scimHeaders,
      payload: { emails: [{ value: "a@" + ".".repeat(60_000) + "@", primary: true }] },
    });
    expect(r.statusCode).toBe(400);
    // Con /^[^\s@]+@[^\s@]+\.[^\s@]+$/ este pedido bloqueaba el proceso ~8 s.
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("PATCH y PUT de un usuario no dejan un correo con dos @ (el control de dominio miraba el segmento del medio)", async () => {
    const created = await app.inject({ method: "POST", url: "/scim/v2/Users", headers: scimHeaders, payload: { userName: "cambia@empresa.test" } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const emailOf = async () => (await db.one<any>(`SELECT email FROM users WHERE id = $1`, [id]))!.email;
    for (const value of ["x@empresa.test@otro.example", "@empresa.test", "con espacio@empresa.test", "sin-punto@empresa"]) {
      const patch = await app.inject({
        method: "PATCH",
        url: `/scim/v2/Users/${id}`,
        headers: scimHeaders,
        payload: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "userName", value }] },
      });
      expect(patch.statusCode, value).toBe(400);
      expect(await emailOf()).toBe("cambia@empresa.test");
    }
    const put = await app.inject({
      method: "PUT",
      url: `/scim/v2/Users/${id}`,
      headers: scimHeaders,
      payload: { emails: [{ value: "x@empresa.test@otro.example", primary: true }] },
    });
    expect(put.statusCode).toBe(400);
    expect(await emailOf()).toBe("cambia@empresa.test");
    // Un cambio válido dentro del dominio verificado sigue funcionando.
    const ok = await app.inject({
      method: "PATCH",
      url: `/scim/v2/Users/${id}`,
      headers: scimHeaders,
      payload: {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: [{ op: "replace", path: "userName", value: "nuevo@empresa.test" }],
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(await emailOf()).toBe("nuevo@empresa.test");
  });

  it("PATCH de un grupo valida displayName como POST y PUT (antes quedaba «null», «[object Object]» o vacío)", async () => {
    const created = await app.inject({ method: "POST", url: "/scim/v2/Groups", headers: scimHeaders, payload: { displayName: "Ventas" } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const nameOf = async () => (await db.one<any>(`SELECT name FROM groups WHERE id = $1`, [id]))!.name;
    const patch = (Operations: unknown[]) =>
      app.inject({
        method: "PATCH",
        url: `/scim/v2/Groups/${id}`,
        headers: scimHeaders,
        payload: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations },
      });
    for (const value of [null, "", "   ", { a: 1 }, 42, "x".repeat(201)]) {
      expect((await patch([{ op: "replace", path: "displayName", value }])).statusCode, JSON.stringify(value).slice(0, 30)).toBe(400);
      expect(await nameOf()).toBe("Ventas");
    }
    expect((await patch([{ op: "replace", value: { displayName: "" } }])).statusCode).toBe(400);
    expect(await nameOf()).toBe("Ventas");
    expect((await patch([{ op: "replace", path: "displayName", value: "  Ventas LATAM  " }])).statusCode).toBeLessThan(300);
    expect(await nameOf()).toBe("Ventas LATAM");
  });
});
