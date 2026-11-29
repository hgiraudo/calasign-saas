// Auditoría, fase 2, bloque 7 (F2-75): un «verificar» manual que falla sobre un dominio ya verificado no posterga la
// re-verificación periódica. Antes dejaba last_checked_at = now(), y repitiéndolo cada menos de 6 h el dominio quedaba
// verificado para siempre aunque su dueño real hubiera quitado los registros. App real sobre PGlite, DNS simulado.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "calasign-auditoria-dominios-"));
delete process.env.DATABASE_URL;

type Db = Awaited<ReturnType<(typeof import("../src/infra/db"))["createDb"]>>;
type App = Awaited<ReturnType<(typeof import("../src/app"))["buildApp"]>>;
let db: Db;
let app: App;
let tenant = "";
const KEY = "cs_test_auditoria_dominios_key";
const auth = { authorization: `Bearer ${KEY}` };
const WEB = "firmas.cliente.test";
const SSO = "cliente.test";
const log = { warn() {} };
const noTxt = async () => [] as string[];

beforeAll(async () => {
  const { createDb, migrate } = await import("../src/infra/db");
  const { createBlobStore } = await import("../src/infra/storage");
  const { buildApp } = await import("../src/app");
  const { uuidv7, sha256Hex } = await import("../src/lib/util");
  db = await createDb();
  await migrate(db);
  tenant = uuidv7();
  await db.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, 'Vieja dueña')`, [tenant, `t-${tenant.slice(-8)}`]);
  await db.query(`INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash) VALUES ($1, $2, 'k', 'cs_test', $3)`, [
    uuidv7(),
    tenant,
    sha256Hex(KEY),
  ]);
  // Verificados hace un mes, con el último control hace 7 h y ya con faltas anotadas por el barrido.
  await db.query(
    `INSERT INTO custom_domains (id, tenant_id, domain, verification_token, status, verified_at, last_checked_at, recheck_failures)
     VALUES ($1, $2, $3, 'tok', 'verified', now() - interval '30 days', now() - interval '7 hours', 2)`,
    [uuidv7(), tenant, WEB],
  );
  await db.query(
    `INSERT INTO sso_domains (domain, tenant_id, verification_token, verified_at, last_checked_at, last_error)
     VALUES ($1, $2, 'tok', now() - interval '30 days', now() - interval '7 hours', 'Re-verificación: no se encontró el registro TXT (1er control)')`,
    [SSO, tenant],
  );
  app = await buildApp({ db, blobs: createBlobStore(), logger: false });
  await app.ready();
  // El dueño real del dominio quitó los registros.
  for (const name of [`_calasign-challenge.${WEB}`, `_calasign-sso.${SSO}`]) {
    await app.inject({ method: "POST", url: "/dev/dns-stub", payload: { name, values: [] } });
  }
}, 120_000);
afterAll(async () => {
  await app?.close();
  await db?.close();
});

describe("verificación manual fallida de un dominio ya verificado", () => {
  it("dominio propio: el barrido lo sigue controlando y lo baja", async () => {
    const { recheckVerifiedDomains } = await import("../src/modules/custom-domains");
    const res = await app.inject({ method: "POST", url: "/v1/domains/verify", headers: auth });
    expect(res.statusCode).toBe(200);
    const swept = await recheckVerifiedDomains({ db, log }, { txt: noTxt, routes: async () => false });
    expect(swept).toMatchObject({ checked: 1, demoted: 1 });
    expect((await db.one<{ status: string }>(`SELECT status FROM custom_domains WHERE domain = $1`, [WEB]))?.status).not.toBe("verified");
  });

  it("dominio de SSO: lo mismo, y no pisa la marca de la primera falta", async () => {
    const { recheckVerifiedSsoDomains } = await import("../src/modules/data/sso-domains");
    const res = await app.inject({ method: "POST", url: `/v1/settings/sso/domains/${SSO}/verify`, headers: auth });
    expect(res.statusCode).toBe(200);
    const swept = await recheckVerifiedSsoDomains({ db, log }, noTxt);
    expect(swept).toMatchObject({ checked: 1, demoted: 1 });
    expect((await db.one<{ v: boolean }>(`SELECT verified_at IS NOT NULL AS v FROM sso_domains WHERE domain = $1`, [SSO]))?.v).toBe(false);
  });
});
