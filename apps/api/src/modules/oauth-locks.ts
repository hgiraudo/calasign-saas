// Módulo aparte y sin dependencias: lo usan los revocadores de cualquier módulo (sesiones, contraseña, 2FA, bajas,
// SSO) sin ciclos de importación.
import type { Db } from "../infra/db";

/**
 * Candados de emisión y revocación de tokens OAuth (auditoría F2-16). Con READ COMMITTED, el `UPDATE … SET revoked_at`
 * de una revocación no ve los tokens que un canje simultáneo insertó y todavía no confirmó: ese par quedaba vigente (y
 * su refresh token se seguía renovando) aunque el usuario hubiera desconectado la app o cerrado todas las sesiones.
 *
 * Quien emite (canje de código o de refresh, client_credentials, el código de la pantalla de consentimiento) toma el
 * candado compartido de su organización, usuario y app, y el canje de refresh además el exclusivo de su familia; quien
 * revoca toma el exclusivo de lo que revoca. Así la revocación espera a que terminen los canjes en curso, y su UPDATE
 * (una sentencia nueva, con una foto nueva) ve lo que emitieron; un canje que llega después espera a la revocación y
 * relee el estado (token, código, app o sesión) ya revocado. Son candados de transacción (`pg_advisory_xact_lock*`):
 * hay que tomarlos dentro de `db.tx`, antes de bloquear filas de oauth_tokens u oauth_authorization_codes, y siempre en
 * este orden (organización, usuario, apps, familia) para que dos transacciones no se esperen en cruz. En PGlite (una
 * sola conexión) no esperan nunca.
 */
export interface OAuthGrantScope {
  tenantId?: string | null;
  userId?: string | null;
  clientIds?: (string | null | undefined)[];
  familyId?: string | null;
}

export async function lockOAuthGrants(db: Db, scope: OAuthGrantScope, mode: "issue" | "revoke"): Promise<void> {
  const fn = mode === "issue" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
  const keys: [string, string][] = [];
  if (scope.tenantId) keys.push([fn, `oauth:tenant:${scope.tenantId}`]);
  if (scope.userId) keys.push([fn, `oauth:user:${scope.userId}`]);
  for (const c of [...new Set(scope.clientIds?.filter((x): x is string => !!x))].sort()) keys.push([fn, `oauth:client:${c}`]);
  // La familia, siempre exclusiva: dos canjes de la misma familia no corren a la vez, y la revocación por reúso de un
  // refresh token (o de un código) alcanza a lo que emitiría otro canje de la familia.
  if (scope.familyId) keys.push(["pg_advisory_xact_lock", `oauth:family:${scope.familyId}`]);
  for (const [f, key] of keys) await db.query(`SELECT ${f}(hashtextextended($1, 0))`, [key]);
}
