// Registro de eventos append-only encadenado por hash. Debe llamarse dentro de una transacción
// que ya tomó el lock del sobre (SELECT … FOR UPDATE), para serializar `seq`.
import type { Db } from "./db";
import { canonicalJson, sha256Hex } from "../lib/util";
import { queueWebhookFanout } from "./webhook-outbox";

export const GENESIS_HASH = "0".repeat(64);

export interface Actor {
  type: "user" | "api_key" | "recipient" | "system";
  id?: string | null;
  label?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export const SYSTEM: Actor = { type: "system", label: "CalaSign" };

/**
 * Versión de la fórmula del hash con la que se escriben los eventos nuevos. La 1 cubría seq, type, actor_type, actor_id,
 * ip, user_agent, data y occurred_at. La 2 suma `actor_label` (el nombre que imprime la línea de tiempo del
 * certificado), `envelope_id` (un evento no se puede pasar a la cadena de otro sobre) y la propia versión (`v`).
 * Los eventos ya escritos no se recalculan (la evidencia no se edita): se verifican con la fórmula con la que nacieron.
 */
export const HASH_VERSION = 2;

interface HashedRow {
  seq: number;
  type: string;
  actor_type: string;
  actor_id?: string | null;
  actor_label?: string | null;
  envelope_id?: string | null;
  ip?: string | null;
  user_agent?: string | null;
  data?: unknown;
  occurred_at: Date | string;
}

/** JSON canónico de lo que cubre el hash de un evento, según la versión de la fórmula. */
export function canonicalEventBody(r: HashedRow, version: 1 | 2): string {
  const v1 = {
    seq: r.seq,
    type: r.type,
    actor_type: r.actor_type,
    actor_id: r.actor_id ?? null,
    ip: r.ip ?? null,
    user_agent: r.user_agent ?? null,
    data: r.data ?? {},
    occurred_at: new Date(r.occurred_at).toISOString(),
  };
  return canonicalJson(version === 1 ? v1 : { ...v1, v: 2, actor_label: r.actor_label ?? null, envelope_id: r.envelope_id ?? null });
}

/**
 * Con qué versión de la fórmula se escribió el evento: la que reproduce su hash sobre `prev`; null si ninguna (el
 * evento o lo que lo precede fue alterado). No hay columna de versión: un evento v2 al que le cambian el nombre no pasa
 * por v1, porque el cuerpo v1 no lleva `v` y da otro hash.
 */
export function eventHashVersion(r: HashedRow & { hash: string }, prev: string): 1 | 2 | null {
  for (const version of [2, 1] as const) if (sha256Hex(`${prev}\n${canonicalEventBody(r, version)}`) === r.hash) return version;
  return null;
}

export async function appendEvent(
  db: Db,
  e: { tenantId: string; envelopeId: string; type: string; actor: Actor; data?: Record<string, unknown> },
) {
  const last = await db.one<{ seq: number; hash: string }>(
    `SELECT seq, hash FROM envelope_events WHERE envelope_id = $1 ORDER BY seq DESC LIMIT 1`,
    [e.envelopeId],
  );
  const seq = (last?.seq ?? 0) + 1;
  const prevHash = last?.hash ?? GENESIS_HASH;
  const occurredAt = new Date().toISOString();
  const body = { data: e.data ?? {} };
  const hash = sha256Hex(
    `${prevHash}\n${canonicalEventBody(
      {
        seq,
        type: e.type,
        actor_type: e.actor.type,
        actor_id: e.actor.id,
        actor_label: e.actor.label,
        envelope_id: e.envelopeId,
        ip: e.actor.ip,
        user_agent: e.actor.userAgent,
        data: body.data,
        occurred_at: occurredAt,
      },
      HASH_VERSION,
    )}`,
  );
  await db.query(
    `INSERT INTO envelope_events (tenant_id, envelope_id, seq, type, actor_type, actor_id, actor_label, ip, user_agent, data, occurred_at, prev_hash, hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      e.tenantId,
      e.envelopeId,
      seq,
      e.type,
      e.actor.type,
      e.actor.id ?? null,
      e.actor.label ?? null,
      e.actor.ip ?? null,
      e.actor.userAgent ?? null,
      JSON.stringify(body.data),
      occurredAt,
      prevHash,
      hash,
    ],
  );
  // El destinatario del evento: el que diga data.recipientId (p. ej. un rechazo en persona registrado a nombre del
  // anfitrión) o, si no, el actor cuando es un destinatario.
  const recipientId = typeof e.data?.recipientId === "string" ? e.data.recipientId : e.actor.type === "recipient" ? e.actor.id ?? null : null;
  await queueWebhookFanout(db, e.tenantId, e.envelopeId, e.type, seq, e.data ?? {}, recipientId);
  return { seq, hash };
}

/** Recalcula la cadena completa. Devuelve el primer seq roto, o null si está íntegra. */
export async function verifyChain(db: Db, envelopeId: string): Promise<{ ok: boolean; brokenAt: number | null; head: string }> {
  const rows = await db.query<any>(`SELECT * FROM envelope_events WHERE envelope_id = $1 ORDER BY seq`, [envelopeId]);
  return verifyRows(rows);
}

/** Verifica la cadena sobre filas ya leídas (ordenadas por seq): el certificado usa la misma foto que imprime. */
export function verifyRows(rows: any[]): { ok: boolean; brokenAt: number | null; head: string } {
  let prev = GENESIS_HASH;
  for (const r of rows) {
    // Cada evento con la fórmula con la que se escribió (v2 o, los anteriores al cambio, v1).
    if (r.prev_hash !== prev || eventHashVersion(r, prev) === null) return { ok: false, brokenAt: r.seq, head: prev };
    prev = r.hash;
  }
  return { ok: true, brokenAt: null, head: prev };
}
