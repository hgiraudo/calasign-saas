# Verificación de identidad del firmante (KYC)

Código: `apps/api/src/modules/identity/` (`kyc.ts` rutas y resultado, `providers.ts` adaptadores, `namematch.ts`
comparación de nombres). El remitente la pide por destinatario (`idVerification: {provider, level}`); el firmante la
hace después del código (OTP) y antes de ver los documentos.

## Niveles y control del resultado

| Nivel | Exige |
| --- | --- |
| `document` | documento aprobado por el proveedor |
| `document_selfie` | además, coincidencia selfie / documento |
| `document_selfie_liveness` | además, prueba de vida aprobada (`liveness === true`) |

CalaSign no confía solo en el "aprobado" del proveedor: el flujo o la integración configurados en Veriff o Truora pueden
no incluir la selfie o la prueba de vida. Para un nivel con selfie hace falta la coincidencia facial (puntaje
`faceMatchScore` ≥ `IDV_FACE_MATCH_THRESHOLD`, o una decisión explícita del proveedor, p. ej. la validación
`face-recognition` de Truora en `success`) y para el de liveness la prueba de vida (`liveness === true`).

**Capacidades declaradas de la integración.** La decisión de Veriff no suele traer `faceMatch.similarity` ni un
booleano de prueba de vida. Por eso una aprobación se completa con lo que la integración declara hacer:

- **Veriff**: `VERIFF_INTEGRATION_LEVEL` (una sola integración para todos los sobres). Política:
  - **Definida explícitamente**: con `document` una aprobación no cuenta como coincidencia facial; con
    `document_selfie` sí; con `document_selfie_liveness`, además como prueba de vida (salvo un dato contrario).
  - **Sin definir (o con un valor inválido)**: no se infiere **nada** de la integración; la evidencia nunca afirma un
    control que Veriff no informó. Como la decisión de Veriff no suele traer el puntaje facial ni la prueba de vida,
    una verificación con selfie terminaría siempre en `level_not_met` y el firmante quedaría trabado: por eso, sin la
    variable, Veriff solo se ofrece para el nivel `document`. Pedir `document_selfie` o `document_selfie_liveness` con
    Veriff responde 400 `identity_provider_unavailable` al armar el sobre y bloquea el envío, con un mensaje para el
    remitente que nombra `VERIFF_INTEGRATION_LEVEL`. La API y el worker avisan al arrancar.

  Definila con lo que hace la integración del panel de Veriff (`document` si no hace la selfie, `document_selfie` para
  el flujo estándar con selfie y coincidencia facial, `document_selfie_liveness` si hace la prueba de vida).
- **Truora**: un flujo propio del nivel (`TRUORA_FLOW_ID_<NIVEL>`) se arma con las validaciones del nivel, así que una
  aprobación con ese flujo cumple el nivel. El flujo genérico (`TRUORA_FLOW_ID`) no declara nada: el resultado tiene que
  traer los datos.

Cada verificación guarda al iniciarse el nivel que declaraba explícitamente la integración
(`identity_verifications.integration_level`; `none` si no declaraba nada, p. ej. Veriff sin la variable): el resultado se completa con ese nivel y no con la configuración del momento del
resultado, así cambiar `VERIFF_INTEGRATION_LEVEL` o los flujos de Truora no afecta a las verificaciones en curso. Las
filas anteriores a la columna (`NULL`) cuentan como `none`: no se infiere nada.

Un dato contrario explícito siempre gana: puntaje facial bajo el umbral o `faceMatched` en false (`face_mismatch`),
`liveness` en false (`liveness_failed`). Esas son fallas del firmante y consumen un intento. Lo inferido queda en la
evidencia (`inferredFromIntegration` en `recipient.identity_verified` y en el resultado guardado) y el certificado lo
muestra tal cual, sin puntaje: "rostro (informado por la integración del proveedor)".

**`level_not_met`**: el proveedor aprobó pero el resultado no trae el control que pide el nivel y la integración no lo
declara. Es un problema de configuración, no del firmante: **no consume un intento**, el evento
`recipient.identity_failed` lleva `configurationIssue: true` y el remitente ve el motivo en el detalle del destinatario.
Repetir la verificación daría lo mismo y abriría otra sesión paga, así que el inicio queda bloqueado (409
`identity_level_not_supported`) hasta que el remitente revise la configuración y reinicie la verificación.

Después se controlan el nombre (`name_mismatch`) y el número de documento (`document_number_mismatch`).

**Disponibilidad por nivel.** Un proveedor puede estar configurado y no poder hacer un nivel: Truora sin flujo para el
nivel, o un nivel por encima de `VERIFF_INTEGRATION_LEVEL` (sin definirla, por encima de `document`). Pedir ese nivel al armar el sobre responde 400
`identity_provider_unavailable` con el motivo (para Veriff, la variable a definir). Un borrador armado antes de estas
reglas (o de un cambio de configuración) no se envía: el envío lo informa como problema (`identity_provider_unavailable`
en `envelope_incomplete`, con el destinatario, el proveedor y el nivel). En un sobre ya enviado, el inicio de la
verificación responde 503 con un mensaje neutro para el firmante; el remitente ve el motivo en el detalle del
destinatario (`unavailableReason`) y lo resuelve reiniciando con otro nivel o proveedor (ver "Reinicio").

## Configuración

| Variable | Default | Uso |
| --- | --- | --- |
| `VERIFF_API_KEY`, `VERIFF_SHARED_SECRET`, `VERIFF_BASE_URL` | — | integración de Veriff (una sola). |
| `VERIFF_INTEGRATION_LEVEL` | sin definir (con aviso al arrancar): no se infiere nada y Veriff solo se ofrece para `document` | controles que hace la integración de Veriff (`document`, `document_selfie`, `document_selfie_liveness`). Definida, una aprobación cumple hasta ese nivel salvo un dato contrario explícito; los niveles superiores no se pueden pedir con Veriff (al armar o enviar el sobre, 400 con el nombre de la variable). Tiene que coincidir con lo configurado en el panel de Veriff. |
| `TRUORA_API_KEY`, `TRUORA_WEBHOOK_SECRET` | — | Truora (Digital Identity). |
| `TRUORA_FLOW_ID` | — | flujo por defecto. |
| `TRUORA_FLOW_ID_DOCUMENT`, `TRUORA_FLOW_ID_DOCUMENT_SELFIE`, `TRUORA_FLOW_ID_DOCUMENT_SELFIE_LIVENESS` | `TRUORA_FLOW_ID` | flujo por nivel (documento; + reconocimiento facial; + prueba de vida). Truora queda configurado con `TRUORA_FLOW_ID` o con al menos uno de estos; un nivel sin flujo no puede pedirse ni iniciarse. Un flujo propio del nivel declara sus controles (una aprobación cumple el nivel salvo un dato contrario). |
| `IDV_FACE_MATCH_THRESHOLD` | `0.8` | similitud mínima (0..1) selfie / documento. Vacía o ilegible = `0.8`. |
| `IDV_PENDING_TIMEOUT_HOURS` | `24` | horas sin actividad del proveedor que una verificación de Veriff o Truora puede esperar el resultado. |
| `IDV_MOCK_ENABLED` | — | `1` habilita el proveedor de prueba en producción (no recomendado). |

## Ciclo de vida

- **Veriff `resubmission_requested`**: queda en revisión (la verificación sigue en curso y la página de Veriff sirve
  para reenviar las fotos); la decisión posterior de la misma sesión la reemplaza.
- **Truora**: el webhook (JWT HS256) puede traer varios eventos; se procesan todos. El resultado se consulta por
  `process_id`; mientras no llegó ningún webhook no hay consulta posible (la API no documenta una búsqueda por
  `account_id`). La referencia que queda en la evidencia y el certificado es el `process_id`.
- **Sin resultado**: el barrido periódico (`identity-stale`) da por vencidas las verificaciones de un proveedor
  externo sin actividad del proveedor hace más de `IDV_PENDING_TIMEOUT_HOURS` (estado `expired`, motivo
  `provider_timeout`, evento `recipient.identity_expired`). El plazo corre desde `updated_at` (inicio, webhooks,
  resultados en revisión); la consulta del firmante cada 5 s usa `polled_at` y no lo corre. No consume un intento: el
  firmante puede volver a empezar. Si la decisión llega después del vencimiento y la verificación sigue siendo la última
  del destinatario (sin verificar, de turno y con el sobre en curso), se registra normalmente (`lateAfterTimeout` en la
  evidencia).
- **Sesión abandonada o vencida en el proveedor**: los estados `abandoned` y `expired` de Veriff y `expired` de Truora
  no son una decisión. La verificación queda `expired` (motivo `provider_abandoned` o `provider_expired`, evento
  `recipient.identity_expired`), no consume un intento y el firmante puede volver a empezar. Un «en revisión» repetido
  que trae la consulta del firmante no renueva `updated_at`.
- **Sobre cerrado**: al completarse, rechazarse, anularse o vencer el sobre (cualquier transición; disparador de la
  migración `0109`) se cancelan las verificaciones en curso. Las fotos y el envío exigen el sobre en curso y no vencido
  y el destinatario de turno, con el sobre bloqueado. Las fotos guardadas se borran con la retención del sobre.
- **Las fotos guardadas no se leen desde la aplicación**: se guardan sin metadatos y cifradas con la clave de la
  aplicación (`encryptBytes`, `kyc.ts`), queda su SHA-256 en `identity_captures` como evidencia y ninguna ruta de la
  API ni job las descifra o las devuelve. Es a propósito según el dueño del producto (auditoría del 28-Nov-2026,
  `docs/AUDIT.md` §2.1; no hay un requisito escrito). `decryptBytes` (`lib/util.ts`) no tiene llamadas fuera de los
  tests: queda para recuperar una imagen a mano ante un pedido formal. Una ruta que las muestre tendría que ir con
  permiso propio y registro en la auditoría.
- **Reinicio por el remitente**: `POST /v1/envelopes/{id}/recipients/{recipientId}/identity/reset` (botón en el
  detalle del sobre) anula las verificaciones anteriores y devuelve todos los intentos (`recipient.identity_reset`).
  Con `{provider, level}` (opcionales) cambia además el proveedor o el nivel, con las mismas reglas que al armar el
  sobre (plan, rol, disponibilidad: 400 `identity_provider_unavailable`); el cambio queda en la evidencia. Sin cambio,
  si el proveedor sigue sin poder hacer el nivel, 409 `identity_level_not_supported` (reiniciar no lo arreglaría).
  Una corrección que cambia el nombre, el contacto o el número de documento (`idDocumentNumber`) hace lo mismo.
- **Firma integrada de un destinatario no embebido**: el token de sesión del integrador (canje de `/embed/:code`)
  deja de valer cuando el destinatario queda verificado, salvo que la verificación aprobada se haya iniciado desde esa
  misma sesión (`identity_verifications.session_token_hash`, migración `0112`): así la ceremonia que abrió el
  integrador se puede terminar. Si la verificación se retoma, recibe fotos, se envía o se consulta desde otro token (el
  link del destinatario u otra sesión), deja de estar atada y la sesión se revoca al verificarse.
- **Uso del plan**: cuentan las verificaciones del mes salvo las reservas canceladas que nunca abrieron una sesión en el
  proveedor. Si la sesión se crea en el proveedor después de que la reserva se canceló (el sobre se cerró mientras
  tanto), `provider_ref` se guarda igual y cuenta.

## Comparación de nombres

Sin acentos ni mayúsculas, con partículas ("de", "da", "van"…) ignoradas y tolerancia a errores menores. Las letras
latinas sin descomposición se transliteran (ł→l, ı→i, ø→o, đ→d, æ→ae, ß→ss, œ→oe, þ→th); los nombres en cirílico o
griego se comparan en su escritura (no se transliteran entre escrituras).
