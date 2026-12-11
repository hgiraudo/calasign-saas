// Un Postgres real y descartable para los tests que PGlite no puede reproducir: PGlite tiene una sola conexión, así que
// las carreras entre transacciones (candados de fila, lo que ve un UPDATE en READ COMMITTED) no existen ahí.
//
// Usa los binarios instalados (PG_BIN, o el /usr/lib/postgresql/<versión>/bin más nuevo, o `pg_config --bindir`) y
// levanta un cluster propio en una carpeta temporal: sin servicio del sistema, sin TCP (sólo socket unix) y sin fsync.
// Sin binarios, `pgRealBin()` devuelve null y el test se saltea; con CALASIGN_PG_REAL=1 (qa.sh) eso es un error.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function pgRealBin(): string | null {
  const ok = (dir: string) => existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl"));
  if (process.env.PG_BIN) return ok(process.env.PG_BIN) ? process.env.PG_BIN : null;
  const base = "/usr/lib/postgresql";
  if (existsSync(base)) {
    const versions = readdirSync(base)
      .filter((v) => /^\d+$/.test(v))
      .sort((a, b) => Number(b) - Number(a));
    for (const v of versions) if (ok(join(base, v, "bin"))) return join(base, v, "bin");
  }
  try {
    const dir = execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim();
    return ok(dir) ? dir : null;
  } catch {
    return null;
  }
}

/** Si qa.sh pide el Postgres real (CALASIGN_PG_REAL=1) y no está, el test falla en vez de saltearse en silencio. */
export function pgRealRequired(): boolean {
  return process.env.CALASIGN_PG_REAL === "1";
}

export interface PgReal {
  url: string;
  stop: () => void;
}

/** Levanta el cluster y crea la base `calasign`. Devuelve la URL (por socket) y cómo apagarlo y borrarlo. */
export function startPgReal(bin: string): PgReal {
  const data = mkdtempSync(join(tmpdir(), "calasign-pg-"));
  // El socket unix tiene un tope de ~107 caracteres de ruta: el TMPDIR de los tests puede ser más largo.
  const sock = join(data, ".s.PGSQL.5432").length < 100 ? data : mkdtempSync("/tmp/cspg-");
  const run = (cmd: string, args: string[]) => execFileSync(join(bin, cmd), args, { stdio: "pipe" });
  run("initdb", ["-D", join(data, "db"), "-A", "trust", "-U", "postgres", "-E", "UTF8", "--locale=C", "--no-sync"]);
  run("pg_ctl", [
    "-D",
    join(data, "db"),
    "-l",
    join(data, "log"),
    "-w",
    "-o",
    `-c listen_addresses= -k ${sock} -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=40`,
    "start",
  ]);
  run("createdb", ["-h", sock, "-U", "postgres", "calasign"]);
  return {
    url: `postgresql://postgres@/calasign?host=${encodeURIComponent(sock)}`,
    stop: () => {
      try {
        run("pg_ctl", ["-D", join(data, "db"), "-m", "immediate", "-w", "stop"]);
      } catch {
        // Ya estaba apagado (o no llegó a arrancar): se borra igual.
      }
      rmSync(data, { recursive: true, force: true });
      if (sock !== data) rmSync(sock, { recursive: true, force: true });
    },
  };
}
