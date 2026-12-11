// Auditoría F2-16 (D-10): una revocación tiene que alcanzar a los tokens que se están emitiendo en ese instante.
//
// Con READ COMMITTED, el UPDATE … SET revoked_at de una revocación no ve el par de tokens que un canje simultáneo insertó
// y todavía no confirmó: ese par quedaba vigente (y su refresh token se seguía renovando). PGlite tiene una sola
// conexión, así que la carrera no existe ahí: este test corre contra un Postgres real y descartable
// (test-support/pg-real.ts). Para que la carrera no dependa de la suerte, un trigger de prueba frena el canje justo
// después de insertar los tokens nuevos (antes de confirmar), y la revocación arranca mientras el canje está frenado.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pgRealBin, pgRealRequired, startPgReal, type PgReal } from "../../../test-support/pg-real";

const bin = pgRealBin();
if (!bin && pgRealRequired()) throw new Error("CALASIGN_PG_REAL=1 pero no hay binarios de Postgres (instalá postgresql o definí PG_BIN)");
if (!bin) console.warn("⚠ sin binarios de Postgres: se saltean los tests de carreras de OAuth contra un Postgres real");

type Db = Awaited<ReturnType<(typeof import("../src/infra/db"))["createDb"]>>;
type App = Awaited<ReturnType<(typeof import("../src/app"))["buildApp"]>>;
let pg: PgReal | null = null;
let db: Db;
let app: App;
let util: typeof import("../src/lib/util");
let tokens: typeof import("../src/modules/oauth-tokens");
let sessions: typeof import("../src/modules/sessions");
let tenant = "";
const ADMIN_KEY = "cs_test_oauth_races_admin_0000000000";

describe.skipIf(!bin)("revocaciones de OAuth contra emisiones simultáneas (Postgres real)", () => {
  beforeAll(async () => {
    pg = startPgReal(bin!);
    process.env.DATABASE_URL = pg.url;
    const { createDb, migrate } = await import("../src/infra/db");
    const { createBlobStore } = await import("../src/infra/storage");
    const { buildApp } = await import("../src/app");
    util = await import("../src/lib/util");
    tokens = await import("../src/modules/oauth-tokens");
    sessions = await import("../src/modules/sessions");
    db = await createDb();
    expect(db.dialect).toBe("pg");
    await migrate(db);
    tenant = util.uuidv7();
    await db.query(`INSERT INTO tenants (id, slug, name, billing_plan) VALUES ($1, $2, 'Org', 'enterprise')`, [tenant, `t-${tenant.slice(-8)}`]);
    await db.query(`INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash) VALUES ($1, $2, 'admin', 'cs_test', $3)`, [
      util.uuidv7(),
      tenant,
      util.sha256Hex(ADMIN_KEY),
    ]);
    await db.query(`CREATE FUNCTION test_slow_issue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.8); RETURN NEW; END $$`);
    app = await buildApp({ db, blobs: createBlobStore(), logger: false });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.close();
    pg?.stop();
  });

  async function newUser() {
    const id = util.uuidv7();
    await db.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Ana', 'scrypt$x')`, [id, `u-${id.slice(-12)}@x.test`]);
    await db.query(`INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`, [tenant, id]);
    const cookie = util.randomToken();
    await db.query(
      `INSERT INTO sessions (token_hash, user_id, tenant_id, expires_at, auth_method) VALUES ($1, $2, $3, now() + interval '1 day', 'password')`,
      [util.sha256Hex(cookie), id, tenant],
    );
    return { id, cookie };
  }

  async function newApp() {
    const id = util.uuidv7();
    const clientId = `cs_cli_${id.slice(-12)}`;
    await db.query(
      `INSERT INTO oauth_clients (id, tenant_id, client_id, name, redirect_uris, grant_types, scopes)
       VALUES ($1, $2, $3, 'app', '{https://app.test/cb}', '{authorization_code,refresh_token}', '{envelopes:read,offline_access}')`,
      [id, tenant, clientId],
    );
    return { id, clientId };
  }

  async function newServiceApp() {
    const id = util.uuidv7();
    const key = util.uuidv7();
    const clientId = `cs_cli_${id.slice(-12)}`;
    await db.query(`INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash) VALUES ($1, $2, 'svc', 'cs_svc', $3)`, [
      key,
      tenant,
      util.sha256Hex(util.randomToken()),
    ]);
    await db.query(
      `INSERT INTO oauth_clients (id, tenant_id, client_id, secret_hash, name, grant_types, scopes, service_api_key_id)
       VALUES ($1, $2, $3, $4, 'svc', '{client_credentials}', '{envelopes:read}', $5)`,
      [id, tenant, clientId, util.sha256Hex("secreto"), key],
    );
    await db.query(`UPDATE api_keys SET oauth_client_id = $2 WHERE id = $1`, [key, id]);
    return { id, clientId };
  }

  const form = (p: Record<string, string>) => ({
    method: "POST" as const,
    url: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams(p).toString(),
  });

  /**
   * Corre `issue` frenado por el trigger después de insertar sus tokens (kind), lanza `revoke` mientras está frenado
   * y espera a los dos. Devuelve la respuesta del canje.
   */
  async function race(kind: "access" | "refresh", issue: () => Promise<any>, revoke: () => Promise<unknown>) {
    await db.query(
      `CREATE TRIGGER test_slow_issue AFTER INSERT ON oauth_tokens FOR EACH ROW WHEN (NEW.kind = '${kind}') EXECUTE FUNCTION test_slow_issue()`,
    );
    try {
      const issued = issue();
      const t0 = Date.now();
      for (;;) {
        const r = await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'PgSleep'`);
        if (r!.n > 0) break;
        if (Date.now() - t0 > 10_000) throw new Error("el canje nunca llegó al trigger");
        await new Promise((ok) => setTimeout(ok, 10));
      }
      const [res] = await Promise.all([issued, revoke()]);
      return res;
    } finally {
      await db.query(`DROP TRIGGER IF EXISTS test_slow_issue ON oauth_tokens`);
    }
  }

  const alive = async (where: string, params: unknown[]) =>
    (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM oauth_tokens WHERE ${where} AND revoked_at IS NULL`, params))!.n;

  async function refreshPair(u: string, c: { id: string }) {
    return tokens.issueTokens(db, {
      clientId: c.id,
      tenantId: tenant,
      userId: u,
      serviceApiKeyId: null,
      scopes: ["envelopes:read", "offline_access"],
      withRefresh: true,
      authMethod: "password",
    });
  }

  it("cerrar todas las sesiones mientras se canjea un refresh token: el par nuevo también queda revocado", async () => {
    const u = await newUser();
    const c = await newApp();
    const first = await refreshPair(u.id, c);
    const res = await race(
      "refresh",
      () => app.inject(form({ grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: c.clientId })),
      () => sessions.closeAllSessions(db, u.id),
    );
    // El canje empezó antes y termina bien, pero lo que emitió no sobrevive a la revocación.
    expect(res.statusCode).toBe(200);
    expect(await alive(`user_id = $1`, [u.id])).toBe(0);
    const again = await app.inject(form({ grant_type: "refresh_token", refresh_token: res.json().refresh_token, client_id: c.clientId }));
    expect(again.statusCode).toBe(400);
  });

  it("desconectar la app mientras se canjea un refresh token: el par nuevo también queda revocado", async () => {
    const u = await newUser();
    const c = await newApp();
    await db.query(`INSERT INTO oauth_consents (client_id, user_id, tenant_id, scopes) VALUES ($1, $2, $3, '{envelopes:read,offline_access}')`, [
      c.id,
      u.id,
      tenant,
    ]);
    const first = await refreshPair(u.id, c);
    await race(
      "refresh",
      () => app.inject(form({ grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: c.clientId })),
      async () => {
        const r = await app.inject({ method: "DELETE", url: `/v1/oauth/connected-apps/${c.clientId}`, cookies: { cs_session: u.cookie } });
        expect(r.statusCode).toBe(204);
      },
    );
    expect(await alive(`client_id = $1 AND user_id = $2`, [c.id, u.id])).toBe(0);
  });

  it("revocar el refresh token (RFC 7009) mientras se canjea: la familia entera queda revocada", async () => {
    const u = await newUser();
    const c = await newApp();
    const first = await refreshPair(u.id, c);
    await race(
      "refresh",
      () => app.inject(form({ grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: c.clientId })),
      async () => {
        const r = await app.inject({ ...form({ token: first.refresh_token!, client_id: c.clientId }), url: "/oauth/revoke" });
        expect(r.statusCode).toBe(200);
      },
    );
    expect(await alive(`client_id = $1 AND user_id = $2`, [c.id, u.id])).toBe(0);
  });

  it("cerrar todas las sesiones mientras se canjea un código de autorización: los tokens emitidos quedan revocados", async () => {
    const u = await newUser();
    const c = await newApp();
    const verifier = util.randomToken() + util.randomToken();
    const d = await app.inject({
      method: "POST",
      url: "/v1/oauth/authorize/decision",
      cookies: { cs_session: u.cookie },
      payload: {
        response_type: "code",
        client_id: c.clientId,
        redirect_uri: "https://app.test/cb",
        scope: "envelopes:read offline_access",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        approve: true,
      },
    });
    expect(d.statusCode).toBe(200);
    const code = new URL(d.json().redirectTo).searchParams.get("code")!;
    await race(
      "refresh",
      () =>
        app.inject(
          form({ grant_type: "authorization_code", code, redirect_uri: "https://app.test/cb", code_verifier: verifier, client_id: c.clientId }),
        ),
      () => sessions.closeAllSessions(db, u.id),
    );
    expect(await alive(`user_id = $1`, [u.id])).toBe(0);
  });

  it("revocar una app de servicio mientras emite un token con client_credentials: el token no sobrevive", async () => {
    const c = await newServiceApp();
    await race(
      "access",
      () => app.inject(form({ grant_type: "client_credentials", client_id: c.clientId, client_secret: "secreto" })),
      async () => {
        const r = await app.inject({ method: "DELETE", url: `/v1/oauth/apps/${c.id}`, headers: { authorization: `Bearer ${ADMIN_KEY}` } });
        expect(r.statusCode).toBe(204);
      },
    );
    expect(await alive(`client_id = $1`, [c.id])).toBe(0);
  });
});
