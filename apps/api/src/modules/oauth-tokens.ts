// OAuth 2.0 — tokens opacos (solo el hash en la base) y control por scope.
// Lo usa authenticate() (context.ts) para aceptar `Authorization: Bearer csat_…` además de las API keys.
import type { FastifyRequest } from "fastify";
import { OAUTH_SCOPE_PERMISSIONS, type OAuthScope, type Permission } from "@calasign/shared";
import type { Db } from "../infra/db";
import { AppError, unauthorized } from "../lib/errors";
import { randomToken, sha256Hex, uuidv7 } from "../lib/util";
import type { AuthContext } from "./context";
import { assertSessionAllowed, ssoSessionTtlHours } from "./identity/sso";

export const ACCESS_PREFIX = "csat_";
export const REFRESH_PREFIX = "csrt_";
export const CODE_PREFIX = "csac_";
export const ACCESS_TTL_SEC = 3600;
export const REFRESH_TTL_SEC = 30 * 24 * 3600;
export const CODE_TTL_SEC = 600;

export function isOAuthAccessToken(token: string) {
  return token.startsWith(ACCESS_PREFIX);
}

/**
 * Tope de una familia de tokens autorizada desde una sesión SSO: el menor entre el que se fijó al emitir el primer token
 * (oauth_tokens.sso_deadline: vencimiento de la sesión SSO que autorizó, o creación del código + duración de la
 * conexión) y el inicio de la familia (su primer token) + la duración de sesión de la conexión
 * (sso_configs.session_ttl_hours, la de la organización del IdP; si se acortó después, también acorta). Como la sesión
 * web SSO, el acceso que dio el IdP no se estira más allá de esa duración con refresh tokens: vencido, hay que volver a
 * autorizar (pasando por el IdP). null si la familia todavía no tiene tokens (empieza ahora).
 */
export async function ssoFamilyDeadline(db: Db, familyId: string, ssoTenantId: string | null): Promise<Date | null> {
  const r = await db.one<{ started: string | null; fixed: string | null; ttl: number | null }>(
    `SELECT (SELECT min(created_at) FROM oauth_tokens WHERE family_id = $1) AS started,
            (SELECT min(sso_deadline) FROM oauth_tokens WHERE family_id = $1) AS fixed,
            (SELECT session_ttl_hours FROM sso_configs WHERE tenant_id = $2) AS ttl`,
    [familyId, ssoTenantId],
  );
  if (!r?.started) return null;
  const byTtl = new Date(r.started).getTime() + ssoSessionTtlHours({ session_ttl_hours: r.ttl }) * 3600_000;
  return new Date(r.fixed ? Math.min(byTtl, new Date(r.fixed).getTime()) : byTtl);
}

/**
 * Tope de una familia nueva autorizada con un código emitido desde una sesión SSO: el menor entre el vencimiento de esa
 * sesión (oauth_authorization_codes.sso_session_expires_at) y la creación del código + la duración de la conexión. Así
 * el tope arranca en la sesión que autorizó, no en el canje.
 */
export async function ssoCodeDeadline(
  db: Db,
  code: { created_at: string | Date; sso_session_expires_at?: string | Date | null; sso_tenant_id: string | null },
): Promise<Date> {
  const byTtl = new Date(code.created_at).getTime() + (await ssoTtlSeconds(db, code.sso_tenant_id)) * 1000;
  return new Date(code.sso_session_expires_at ? Math.min(byTtl, new Date(code.sso_session_expires_at).getTime()) : byTtl);
}

/** Duración de la conexión SSO de la organización, en segundos (para una familia que empieza ahora). */
async function ssoTtlSeconds(db: Db, ssoTenantId: string | null): Promise<number> {
  const r = ssoTenantId
    ? await db.one<{ session_ttl_hours: number | null }>(`SELECT session_ttl_hours FROM sso_configs WHERE tenant_id = $1`, [ssoTenantId])
    : null;
  return ssoSessionTtlHours(r) * 3600;
}

/**
 * Emite un access token (y opcionalmente un refresh token de la misma familia). Quien llama, dentro de una
 * transacción con los candados de emisión tomados (lockOAuthGrants, F2-16).
 */
export async function issueTokens(
  db: Db,
  t: {
    clientId: string;
    tenantId: string;
    userId: string | null;
    serviceApiKeyId: string | null;
    scopes: string[];
    /** Scopes del refresh token (por defecto, los del access token): un refresh con scope más chico conserva los de la concesión. */
    refreshScopes?: string[];
    familyId?: string;
    codeHash?: string | null;
    withRefresh: boolean;
    /** Cómo se autenticó el usuario que autorizó (ver userTokenAllowed). */
    authMethod?: string | null;
    ssoTenantId?: string | null;
    /** Familia nueva autorizada desde una sesión SSO: tope ya calculado (ver ssoCodeDeadline). */
    ssoDeadline?: Date | null;
  },
) {
  const familyId = t.familyId ?? uuidv7();
  // Autorizado desde una sesión SSO: ningún token de la familia vence después del tope (ver ssoFamilyDeadline).
  let cap: string | null = null;
  if (t.authMethod === "sso") {
    const deadline = t.familyId ? await ssoFamilyDeadline(db, t.familyId, t.ssoTenantId ?? null) : null;
    const fresh = Date.now() + (await ssoTtlSeconds(db, t.ssoTenantId ?? null)) * 1000;
    cap = (deadline ?? new Date(t.ssoDeadline ? Math.min(fresh, t.ssoDeadline.getTime()) : fresh)).toISOString();
  }
  const access = ACCESS_PREFIX + randomToken(32);
  const accessRow = await db.one<{ expires_at: string }>(
    `INSERT INTO oauth_tokens (id, token_hash, kind, client_id, tenant_id, user_id, service_api_key_id, scopes, family_id, code_hash, expires_at, auth_method, sso_tenant_id, sso_deadline)
     VALUES ($1,$2,'access',$3,$4,$5,$6,$7,$8,$9, LEAST(now() + ($10 || ' seconds')::interval, COALESCE($13::timestamptz, 'infinity')), $11, $12, $13::timestamptz)
     RETURNING expires_at`,
    [
      uuidv7(),
      sha256Hex(access),
      t.clientId,
      t.tenantId,
      t.userId,
      t.serviceApiKeyId,
      t.scopes,
      familyId,
      t.codeHash ?? null,
      String(ACCESS_TTL_SEC),
      t.authMethod ?? null,
      t.ssoTenantId ?? null,
      cap,
    ],
  );
  let refresh: string | null = null;
  if (t.withRefresh) {
    refresh = REFRESH_PREFIX + randomToken(32);
    await db.query(
      `INSERT INTO oauth_tokens (id, token_hash, kind, client_id, tenant_id, user_id, service_api_key_id, scopes, family_id, code_hash, expires_at, auth_method, sso_tenant_id, sso_deadline)
       VALUES ($1,$2,'refresh',$3,$4,$5,$6,$7,$8,$9, LEAST(now() + ($10 || ' seconds')::interval, COALESCE($13::timestamptz, 'infinity')), $11, $12, $13::timestamptz)`,
      [
        uuidv7(),
        sha256Hex(refresh),
        t.clientId,
        t.tenantId,
        t.userId,
        t.serviceApiKeyId,
        t.refreshScopes ?? t.scopes,
        familyId,
        t.codeHash ?? null,
        String(REFRESH_TTL_SEC),
        t.authMethod ?? null,
        t.ssoTenantId ?? null,
        cap,
      ],
    );
  }
  return {
    access_token: access,
    token_type: "Bearer" as const,
    expires_in: cap
      ? Math.max(0, Math.min(ACCESS_TTL_SEC, Math.floor((new Date(accessRow!.expires_at).getTime() - Date.now()) / 1000)))
      : ACCESS_TTL_SEC,
    ...(refresh ? { refresh_token: refresh } : {}),
    scope: t.scopes.join(" "),
  };
}

export interface ResolvedOAuthToken {
  tokenId: string;
  clientId: string;
  clientPublicId: string;
  clientName: string;
  tenantId: string;
  userId: string | null;
  userLabel: string | null;
  serviceApiKeyId: string | null;
  scopes: OAuthScope[];
  authMethod: string | null;
  ssoTenantId: string | null;
  createdAt: Date;
}

/** Resuelve un access token vigente; null si no existe, venció o fue revocado. */
export async function resolveAccessToken(db: Db, token: string): Promise<ResolvedOAuthToken | null> {
  const r = await db.one<any>(
    `SELECT t.id, t.client_id, t.tenant_id, t.user_id, t.service_api_key_id, t.scopes, t.auth_method, t.sso_tenant_id, t.created_at,
            c.client_id AS public_id, c.name AS client_name,
            u.name AS user_name, u.email AS user_email
       FROM oauth_tokens t JOIN oauth_clients c ON c.id = t.client_id
       LEFT JOIN users u ON u.id = t.user_id
       LEFT JOIN api_keys k ON k.id = t.service_api_key_id
      WHERE t.token_hash = $1 AND t.kind = 'access' AND t.revoked_at IS NULL AND t.expires_at > now() AND c.revoked_at IS NULL
        AND (t.service_api_key_id IS NULL OR k.revoked_at IS NULL)`,
    [sha256Hex(token)],
  );
  if (!r) return null;
  db.query(`UPDATE oauth_tokens SET last_used_at = now() WHERE id = $1`, [r.id]).catch(() => {});
  return {
    tokenId: r.id,
    clientId: r.client_id,
    clientPublicId: r.public_id,
    clientName: r.client_name,
    tenantId: r.tenant_id,
    userId: r.user_id,
    userLabel: r.user_id ? `${r.user_name} <${r.user_email}>` : null,
    serviceApiKeyId: r.service_api_key_id,
    scopes: r.scopes,
    authMethod: r.auth_method ?? null,
    ssoTenantId: r.sso_tenant_id ?? null,
    createdAt: new Date(r.created_at),
  };
}

/** Organización de un access token vigente (solo lectura, para el límite de pedidos: context.ts bearerCredentialTenant). */
export async function accessTokenTenant(db: Db, token: string): Promise<string | null> {
  const r = await db.one<{ tenant_id: string }>(
    `SELECT t.tenant_id FROM oauth_tokens t JOIN oauth_clients c ON c.id = t.client_id
      WHERE t.token_hash = $1 AND t.kind = 'access' AND t.revoked_at IS NULL AND t.expires_at > now() AND c.revoked_at IS NULL`,
    [sha256Hex(token)],
  );
  return r?.tenant_id ?? null;
}

/**
 * Un token de usuario vale solo mientras valdría la sesión con la que se autorizó:
 *  - el usuario sigue siendo miembro y el token es de su membresía actual (quitarlo y volver a agregarlo, por la
 *    consola o por SCIM, no revive los tokens anteriores);
 *  - la política de sesiones de la organización lo admite (assertSessionAllowed): con "SSO obligatorio", un token
 *    autorizado con contraseña deja de valer, igual que las sesiones con contraseña.
 * Los tokens anteriores a 0031_r13_integrations no tienen el método: se tratan como autorizados con contraseña.
 */
export async function assertUserTokenAllowed(
  db: Db,
  t: { tenantId: string; userId: string; authMethod: string | null; ssoTenantId: string | null; issuedAt: Date },
) {
  const m = await db.one<any>(`SELECT role, created_at FROM memberships WHERE tenant_id = $1 AND user_id = $2`, [t.tenantId, t.userId]);
  if (!m || t.issuedAt < new Date(m.created_at)) throw new AppError(401, "unauthorized", "Ya no sos miembro de esta organización");
  await assertSessionAllowed(db, { authMethod: t.authMethod ?? "password", ssoTenantId: t.ssoTenantId, userId: t.userId }, t.tenantId, m.role);
}

/** Contexto de autenticación para un access token OAuth (sin acceso cargado todavía). */
export async function oauthAuthContext(db: Db, token: string, ip: string | null, userAgent: string | null): Promise<AuthContext> {
  const o = await resolveAccessToken(db, token);
  if (!o) throw unauthorized();
  if (o.userId)
    await assertUserTokenAllowed(db, {
      tenantId: o.tenantId,
      userId: o.userId,
      authMethod: o.authMethod,
      ssoTenantId: o.ssoTenantId,
      issuedAt: o.createdAt,
    });
  // ssoSession: el token salió de una sesión SSO de esta organización (para la misma excepción de 2FA que la sesión web).
  const oauth = {
    clientId: o.clientId,
    clientPublicId: o.clientPublicId,
    scopes: o.scopes,
    ssoSession: o.authMethod === "sso" && o.ssoTenantId === o.tenantId,
  };
  if (o.userId) {
    return {
      tenantId: o.tenantId,
      userId: o.userId,
      apiKeyId: null,
      actor: { type: "user", id: o.userId, label: `${o.userLabel} vía ${o.clientName}`, ip, userAgent },
      oauth,
    };
  }
  return {
    tenantId: o.tenantId,
    userId: null,
    apiKeyId: o.serviceApiKeyId,
    actor: { type: "api_key", id: o.serviceApiKeyId, label: `App OAuth: ${o.clientName}`, ip, userAgent },
    oauth,
  };
}

/** Permisos RBAC alcanzables con un conjunto de scopes. */
export function permissionsForScopes(scopes: readonly string[]): Set<Permission> {
  const out = new Set<Permission>();
  for (const s of scopes) for (const p of OAUTH_SCOPE_PERMISSIONS[s as OAuthScope] ?? []) out.add(p as Permission);
  return out;
}

/** Recorta los permisos del rol a lo que permiten los scopes del token. */
export function restrictAccessToScopes(a: AuthContext) {
  if (!a.oauth || !a.access) return;
  const allowed = permissionsForScopes(a.oauth.scopes);
  // Un token de un propietario no es un propietario: los atajos "solo/salvo propietarios" (invitar o nombrar
  // propietarios, crear roles o tokens SCIM con cualquier permiso, configurar SSO) ignoraban los scopes, y una app con
  // members:write o settings:write podía tomar la organización entera. Ningún conjunto de scopes cubre todos los
  // permisos (api_keys:manage y billing:manage quedan siempre afuera), así que se lo trata como administrador recortado.
  const role = a.access.role === "owner" ? "admin" : a.access.role;
  a.access = {
    ...a.access,
    role,
    roleName: role === a.access.role ? a.access.roleName : "Administrador",
    permissions: new Set([...a.access.permissions].filter((p) => allowed.has(p))),
  };
}

/**
 * Scope que exige una ruta para un token OAuth. `null`: cualquier token. `"deny"`: nunca con OAuth
 * (API keys, apps OAuth, 2FA, autenticación, etc. solo con la sesión o una API key).
 */
export function requiredScope(url: string, method: string): OAuthScope | null | "deny" {
  const write = !(method === "GET" || method === "HEAD");
  if (url === "/v1/me" || url === "/v1/me/access") return write ? "deny" : null;
  if (url === "/v1/templates/from-envelope/:envelopeId") return "templates:write";
  // Lote: cada elemento (pedido individual con el mismo token) exige su propio scope (get: envelopes:read; void, remind y
  // delete: envelopes:write). El lote en sí no exige ninguno: con envelopes:read, un token solo envelopes:write podía
  // anular de a uno pero no en lote.
  if (url === "/v1/envelopes/batch") return null;
  if (url.startsWith("/v1/envelopes") || /^\/v1\/(bulk-sends|web-forms|reports)(\/|$)/.test(url)) return write ? "envelopes:write" : "envelopes:read";
  // API de eventos (polling y SSE): solo lectura de la actividad de los sobres.
  if (/^\/v1\/events(\/|$)/.test(url)) return "envelopes:read";
  if (url.startsWith("/v1/templates")) return write ? "templates:write" : "templates:read";
  if (/^\/v1\/(agreements|agreement-views|agreement-fields|workflow-runs|negotiations)(\/|$)/.test(url))
    return write ? "envelopes:write" : "envelopes:read";
  if (/^\/v1\/(document-templates|clauses|workflows)(\/|$)/.test(url)) {
    if (/\/(generate|preview|runs)$/.test(url) || url === "/v1/document-templates/render") return write ? "envelopes:write" : "envelopes:read";
    return write ? "templates:write" : "templates:read";
  }
  if (url === "/v1/crm/mappings/:id/send" || url.startsWith("/v1/crm/links")) return write ? "envelopes:write" : "envelopes:read";
  // Listar los mapeos es de quien puede enviar desde un registro (access.ts exige envelopes:create, como /send): con
  // settings:read, un token que podía enviar con un mapeo no podía listarlos para elegirlo.
  if (url === "/v1/crm/mappings" && !write) return "envelopes:write";
  if (url.startsWith("/v1/crm/")) return url.startsWith("/v1/crm/oauth/") ? "deny" : write ? "settings:write" : "settings:read";
  if (url === "/v1/connectors/flows/:id/send" || url.startsWith("/v1/connectors/links")) return write ? "envelopes:write" : "envelopes:read";
  if (url.startsWith("/v1/connectors/")) return url.startsWith("/v1/connectors/oauth/") ? "deny" : write ? "settings:write" : "settings:read";
  if (/^\/v1\/(webhooks|webhook-deliveries)(\/|$)/.test(url)) return "webhooks:manage";
  if (/^\/v1\/(settings|notification-integrations|storage|domains)(\/|$)/.test(url)) return write ? "settings:write" : "settings:read";
  if (/^\/v1\/(members|roles|groups|invitations)(\/|$)/.test(url)) return write ? "members:write" : "members:read";
  if (url.startsWith("/v1/audit-log")) return "audit:read";
  // Firma XML (facturación electrónica): firma en nombre de la organización cualquier contenido, así que pide el alcance
  // de ajustes (los conectores MCP por defecto, con envelopes:write, no llegan).
  if (url === "/v1/xml/sign") return "settings:write";
  if (url.startsWith("/v1/xml/")) return "envelopes:write";
  // Listar certificados exige envelopes:create en la política (para elegir con cuál firmar XML); subir o borrar, settings:manage.
  if (url.startsWith("/v1/certificates")) return write ? "settings:write" : "envelopes:write";
  return "deny";
}

export function enforceOAuthScope(req: FastifyRequest, a: AuthContext) {
  if (!a.oauth) return;
  const url = req.routeOptions?.url ?? req.url.split("?")[0];
  const need = requiredScope(url, req.method);
  if (need === null) return;
  if (need === "deny") throw new AppError(403, "insufficient_scope", "Este endpoint no está disponible con tokens OAuth");
  if (!a.oauth.scopes.includes(need)) {
    throw new AppError(403, "insufficient_scope", `El token no tiene el scope ${need}`, { requiredScope: need });
  }
}

/** Solo una sesión web de usuario (no API key ni token OAuth). */
export function requireUserSession(a: AuthContext | undefined): asserts a is AuthContext & { userId: string } {
  if (!a || !a.userId || a.apiKeyId || a.oauth) throw new AppError(403, "session_required", "Esta operación requiere iniciar sesión en la web");
}
