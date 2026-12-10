#!/bin/bash
# QA nocturno (docs/estandares/tests-automatizados.md §4.4): corre `qa.sh --e2e` y la seguridad sobre el último `main` local en un
# worktree propio (nunca en el checkout compartido, donde puede haber otra sesión trabajando).
#
#   ./scripts/qa-nocturno.sh             una corrida ahora (lo mismo que hace el timer)
#   ./scripts/qa-nocturno.sh --instalar  crea el worktree e instala el timer de systemd de usuario (03:30 cada noche)
#   ./scripts/qa-nocturno.sh --estado    la última corrida y el próximo disparo
#
# La señal de que el QA corre es `systemctl --user status calasign-qa` en verde y la fecha de var/qa-nocturno/ultimo.txt,
# no la ausencia de aviso. En rojo: aviso de escritorio (notify-send) y los logs de qa.sh quedan en el worktree.
#
# Después del QA corre la seguridad: scripts/sast.sh --completo, scripts/dast.sh (activo, API efímera) y
# scripts/dast.sh --remoto $DAST_REMOTO (pasivo; por defecto https://dev.calasign.com, vacío para saltearlo).
#
# Variables: QA_NOCTURNO_DIR (worktree, por defecto ../calasign-qa), QA_WORKERS (3: deja RAM a las otras sesiones),
# QA_TIMEOUT_VITEST_API (25m) y DAST_REMOTO.
set -uo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
WT="${QA_NOCTURNO_DIR:-$(dirname "$REPO")/calasign-qa}"
ESTADO="$REPO/var/qa-nocturno"
UNITS="$HOME/.config/systemd/user"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

instalar() {
  if [ ! -d "$WT" ]; then
    git -C "$REPO" worktree add --detach "$WT" main || exit 1
  fi
  mkdir -p "$UNITS"
  sed "s|@REPO@|$REPO|g" "$REPO/scripts/qa-nocturno/calasign-qa.service" >"$UNITS/calasign-qa.service"
  cp "$REPO/scripts/qa-nocturno/calasign-qa.timer" "$UNITS/calasign-qa.timer"
  systemctl --user daemon-reload
  systemctl --user enable --now calasign-qa.timer
  echo "Instalado. Worktree: $WT"
  [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" = "yes" ] ||
    echo "⚠ Sin linger el timer sólo corre con la sesión abierta (Persistent=true lo recupera al volver). Para que corra" \
      "con la sesión cerrada: sudo loginctl enable-linger $USER"
  systemctl --user list-timers calasign-qa.timer --no-pager
}

estado() {
  [ -f "$ESTADO/ultimo.txt" ] && cat "$ESTADO/ultimo.txt" || echo "Nunca corrió."
  systemctl --user list-timers calasign-qa.timer --no-pager 2>/dev/null
}

case "${1:-}" in
  --instalar) instalar; exit ;;
  --estado) estado; exit ;;
  "") ;;
  *) echo "opción desconocida: $1 (ver la cabecera de $0)" >&2; exit 2 ;;
esac

mkdir -p "$ESTADO"
# Una corrida a la vez. El 9-Dic-2026 la máquina arrancó a las 22:17 y, por Persistent=true, el mantenimiento lanzó
# esta corrida a mano (el servicio del timer todavía esperaba su RandomizedDelaySec) y el timer otra a las 22:20: la
# segunda vació el TMPDIR de la primera (vitest de la API, 137 archivos en rojo por ENOENT en el caché de Vite) y le
# hizo `checkout --force` al worktree en plena corrida. El candado va junto al TMPDIR, que es por usuario y no por
# checkout. La que llega segunda espera a que termine la otra (que escribe ultimo.txt) y sale sin correr: así el
# mantenimiento lee el resultado de hoy y no el de la última noche. Antes del trap de abajo: si systemd la corta
# mientras espera, no marca en rojo una corrida ajena. El subshell cierra el descriptor (9>&-), para que un proceso que
# quede vivo después del QA no retenga el candado.
CANDADO="/var/tmp/calasign-qa-nocturno-$(id -u).lock"
exec 9>"$CANDADO"
if ! flock -n 9; then
  echo "Ya hay un QA nocturno corriendo (candado $CANDADO): se espera a que termine y no se lanza otro."
  flock -w 14400 9 || echo "✗ la otra corrida no terminó en 4 h"
  cat "$ESTADO/ultimo.txt" 2>/dev/null
  exit 0
fi
LOG="$ESTADO/$(date +%Y%m%d-%H%M%S).log"
avisar() {
  # Sin sesión gráfica notify-send falla: el estado queda igual en ultimo.txt y en systemctl.
  notify-send -u critical "CalaSign: QA nocturno en ROJO" "$1" 2>/dev/null || true
}

# Si systemd corta igual (TimeoutStartSec), el SIGTERM llega también acá: que quede escrito en rojo y avise, en vez de
# dejar ultimo.txt con la última noche verde (así pasaron las noches del 10 y 11-Nov-2026 sin aviso).
cortado() {
  echo "✗ ROJO (cortado por systemd) — $(date '+%F %T') — $LOG" >"$ESTADO/ultimo.txt"
  avisar "Cortado por timeout. Log: $LOG"
  exit 143
}
trap cortado TERM INT

# Subshell, no llaves: con { … } el `exit` de adentro terminaba todo el script y nunca se escribía ultimo.txt ni
# salía el aviso (así pasó en rojo la noche del 4-Nov-2026 sin que nadie se enterara).
(
  echo "QA nocturno — $(date '+%F %T')"
  [ -d "$WT" ] || { echo "✗ no existe el worktree $WT (./scripts/qa-nocturno.sh --instalar)"; exit 1; }
  # main es una rama del mismo repo: el worktree la ve sin pull. --force descarta lo que haya quedado de una corrida vieja.
  git -C "$WT" checkout --force --detach main && git -C "$WT" clean -fdq -e var/ || exit 1
  echo "main = $(git -C "$WT" log -1 --format='%h %s')"
  (cd "$WT" && corepack pnpm install --frozen-lockfile --prefer-offline) || { echo "✗ pnpm install"; exit 1; }
  # De noche también WebKit (Safari): suma ~2 min que a mano molestan.
  cd "$WT" || exit 1
  # Temporales propios, en disco: /tmp es tmpfs (RAM) y lo comparten los QA nocturnos de otros proyectos, que corren a
  # la misma hora. Lleno, PGlite fallaba con ENOSPC y vitest se colgaba (10 y 11-Nov-2026). Se vacía en cada corrida.
  # En /var/tmp y no dentro del repo (así estuvo el 12 y 13-Nov, rojo): AppArmor sólo deja a Ghostscript crear
  # temporales en /tmp y /var/tmp, y bajo el repo Node toma el package.json raíz ("type": "module") y los conectores
  # generados en el temporal dejan de cargarse con require.
  export TMPDIR="/var/tmp/calasign-qa-nocturno-$(id -u)"
  rm -rf "$TMPDIR" && mkdir -p "$TMPDIR" || exit 1
  rc=0
  # Cada paso con techo (timeout mata al grupo entero y sale con 124): uno colgado se corta, queda en rojo con su log y
  # los demás corren igual. La suma (180 min) entra en el TimeoutStartSec de la unidad (200 min).
  paso() { local max="$1"; shift; timeout -k 1m "$max" "$@"; local r=$?; [ $r -eq 124 ] && echo "✗ cortado a los $max: $*"; return $r; }
  QA_WORKERS="${QA_WORKERS:-3}" E2E_WEBKIT="${E2E_WEBKIT:-1}" QA_TIMEOUT_VITEST_API="${QA_TIMEOUT_VITEST_API:-25m}" \
    paso 75m ./scripts/qa.sh --e2e || rc=1
  # Seguridad (SEG-48/49): SAST completo, DAST activo contra una API efímera y pasivo contra dev. Uno a la vez, después
  # del QA: ZAP usa ~1 GB de RAM.
  echo; paso 20m ./scripts/sast.sh --completo || rc=1
  echo; paso 60m ./scripts/dast.sh || rc=1
  if [ -n "${DAST_REMOTO-https://dev.calasign.com}" ]; then echo; paso 25m ./scripts/dast.sh --remoto "${DAST_REMOTO-https://dev.calasign.com}" || rc=1; fi
  exit $rc
) 9>&- >"$LOG" 2>&1
RC=$?

COMMIT="$(git -C "$WT" log -1 --format='%h' 2>/dev/null)"
if [ $RC -eq 0 ]; then
  echo "✓ verde — $(date '+%F %T') — main $COMMIT — $LOG" >"$ESTADO/ultimo.txt"
else
  echo "✗ ROJO (rc=$RC) — $(date '+%F %T') — main $COMMIT — $LOG" >"$ESTADO/ultimo.txt"
  avisar "main $COMMIT. Log: $LOG"
fi
# Quedan los últimos 14 logs.
ls -1t "$ESTADO"/*.log 2>/dev/null | tail -n +15 | xargs -r rm -f
cat "$ESTADO/ultimo.txt"
exit $RC
