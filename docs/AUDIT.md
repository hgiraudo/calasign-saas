# Auditoría y refactor — CalaSign SaaS

> Rama `refactor/auditoria-20261128`, creada desde `main` en `70187ce` el 28-Nov-2026, en un worktree propio
> (`~/cala/calasign-auditoria`: el checkout principal lo usan otras sesiones y los timers de QA y mantenimiento).
> Estado: **auditoría terminada** (fases 0 a 7). Los bloqueos y caídas de los primeros bloques ya se llevaron a
> `main` aparte (F2-1, F2-2, F2-11 a F2-15, F2-23, F2-34 a F2-43); todo lo demás está sólo en esta rama.
>
> No reemplaza a los documentos que ya existen: la arquitectura está en [`ARQUITECTURA.md`](ARQUITECTURA.md), las
> reglas en [`estandares/`](estandares/README.md) y el pentest interno anterior en
> [`estandares/seguridad-y-cumplimiento.md` §5.3](estandares/seguridad-y-cumplimiento.md). Acá va el mapa medido hoy y
> los hallazgos de esta pasada.

## Resumen

Se revisó el repo entero por riesgo: `apps/api` y los paquetes, línea por línea; la web, completa en sus páginas
públicas y del firmante y por búsqueda dirigida en el resto de la consola (§2.9 dice qué quedó sin leer). Salieron
**101 hallazgos**:

| Severidad | Total | Corregidos | Requieren decisión | No corregidos |
|---|---|---|---|---|
| crítico | 1 | 1 | 0 | 0 |
| alto | 15 | 14 | 1 | 0 |
| medio | 28 | 26 | 2 | 0 |
| bajo | 55 | 42 | 2 | 11 |
| informativo | 2 | 0 | 0 | 2 |
| **total** | **101** | **83** | **5** | **13** |

- **Lo más grave ya está corregido.** El crítico era un PDF de 713 bytes que tumbaba el proceso (F2-34). De los 15
  altos, 13 están corregidos: casi todos son entradas chicas (un correo, un número, un CSV, un XML, una plantilla, un
  `.p12`) que bloqueaban la API segundos o minutos, varios sin sesión; más una respuesta OCSP forjada que tapaba una
  revocación (F2-35).
- **Dos altos necesitaban tu decisión**: el detector de cambios posteriores a una firma tenía tres huecos (F2-44,
  D-14; corregido el 4-Dic-2026, §2.16) y el mantenimiento automático subía a `main` y desplegaba sin revisión humana
  (F2-93, D-18; mitigado, §2.16).
- **Sin secretos en el historial**: nada que rotar (§2.13).
- **Pentest** (§2.15): DAST activo contra la API efímera local, sin alertas de riesgo alto.
- **Verificación**: cada bloque cerró con `./scripts/qa.sh` en verde; el estado final está en §1.
- **Cambios de comportamiento**: cada bloque lista los suyos al pie de su tabla «Corregido». Los que más se notan son
  los rechazos nuevos (PNG animados, CSV con más de 500 columnas, formularios con campos multilínea enormes, XML con
  más de 16 referencias) y los topes de envío de §2.10, cuyos números eligió el auditor y confirmó el usuario (D-17).

La lista completa ordenada por severidad está en [§2.0](#20-todos-los-hallazgos-por-severidad); lo que espera una
decisión, en [§3](#3-requiere-decisión).

## Índice

- [0. Inventario](#0-inventario)
- [1. Línea base](#1-línea-base)
- [2. Hallazgos](#2-hallazgos)
  - [2.0 Todos los hallazgos, por severidad](#20-todos-los-hallazgos-por-severidad)
  - [2.1 Fase 1: código muerto](#21-fase-1-código-muerto)
  - [2.2 Fase 2, bloque 1: infra y lib](#22-fase-2-bloque-1-appsapisrcinfra-y-appsapisrclib)
  - [2.3 Fase 2, bloque 2: acceso, sesiones e identidad](#23-fase-2-bloque-2-acceso-sesiones-e-identidad)
  - [2.4 Fase 2, bloque 3: firma y evidencia](#24-fase-2-bloque-3-firma-y-evidencia)
  - [2.5 Fase 2, bloque 4: packages/pdf](#25-fase-2-bloque-4-packagespdf)
  - [2.6 Fase 2, bloque 5: cobro y webhooks](#26-fase-2-bloque-5-cobro-y-webhooks)
  - [2.7 Fase 2, bloque 6: acuerdos, MCP, CRM, conectores, IA y formularios web](#27-fase-2-bloque-6-acuerdos-mcp-crm-conectores-ia-y-formularios-web)
  - [2.8 Fase 2, bloque 7: resto de la API](#28-fase-2-bloque-7-resto-de-la-api)
  - [2.9 Fase 2, bloque 8: paquetes, SDKs, web, integraciones, infraestructura y scripts](#29-fase-2-bloque-8-paquetes-sdks-web-integraciones-infraestructura-y-scripts)
  - [2.10 Segunda pasada: hallazgos que habían quedado «no corregidos»](#210-segunda-pasada-hallazgos-que-habían-quedado-no-corregidos)
  - [2.11 Fase 3: lógica duplicada](#211-fase-3-lógica-duplicada)
  - [2.12 Fase 4: bugs](#212-fase-4-bugs)
  - [2.13 Fase 5: seguridad](#213-fase-5-seguridad)
  - [2.14 Fase 6: calidad](#214-fase-6-calidad)
  - [2.15 Fase 7: pentest](#215-fase-7-pentest)
  - [2.16 Después del informe: decisiones que se fueron resolviendo](#216-después-del-informe-decisiones-que-se-fueron-resolviendo)
- [3. Requiere decisión](#3-requiere-decisión)

---

## 0. Inventario

### 0.1 Tamaño

956 archivos versionados, ~195.000 líneas de código y tests, 663 commits desde el 17-Oct-2026. Un solo remoto
(`origin`, GitHub). Sin CI en el repo: no hay `.github/workflows` en la raíz (el único workflow versionado es el del
repo plantilla del nodo de n8n, `integrations/connectors/n8n/repo/.github/`). El QA corre en esta máquina (ver 0.6).

| Parte | Archivos | Líneas | Qué es |
|---|---:|---:|---|
| `apps/api/src` | 163 | 60.313 | API Fastify y worker (monolito modular) |
| `apps/api/test` | 125 | 31.777 | Vitest sobre la app real con PGlite |
| `apps/api/migrations` | 124 | 2.931 | SQL numerado `0001` a `0129`, 107 `CREATE TABLE` |
| `apps/web/src` | 145 | 46.401 | SPA React 18 + Vite (consola, firmante, portal `/developers`) |
| `apps/web/e2e` | 10 | 1.076 | Playwright |
| `packages/pdf` | 57 | 13.400 | Saneamiento, estampado, PAdES, validación de firmas |
| `packages/shared` | 26 | 7.042 | Esquemas Zod y tipos del contrato API ↔ web, motor de acuerdos |
| `packages/xades` | 3 | 887 | Firma XML (DGII, DIAN, SUNAT) |
| `packages/firmador` | 11 | 1.819 | Agente de escritorio para firmar con certificado (PKCS#11, almacén de Windows, .p12) |
| `packages/sdk-node` | 4 | 1.801 | SDK público de Node |
| `sdks/python` | 6 | 1.451 | SDK público de Python (fuera del workspace de pnpm) |
| `integrations` | 125 | 9.400 | Conectores sin código, skill y plugin de Claude, MCPB, complemento de Office |
| `scripts` | 51 | 15.709 | QA, 23 suites e2e, SAST, DAST, mutación, deploy, mantenimiento |
| `infra/dev` | 11 | 182 + Terraform | Entorno dev en AWS y configuración del host |

Archivos de más de 1.000 líneas de código de producto (candidatos de la Fase 2 por tamaño): `openapi.ts` (2.374) y
`openapi-extra.ts` (1.776), que son datos; `agreements/workflows.ts` (1.791), `storage-export.ts` (1.762), `teams.ts`
(1.421), `crm/index.ts` (1.384), `mcp/index.ts` (1.281), `connectors/index.ts` (1.242), `Signer.tsx` (1.233),
`Documents.tsx` (1.191), `envelopes.ts` (1.173), `pdf/revisions.ts` (1.161), `PlatformSettings.tsx` (1.150),
`EnvelopeEdit.tsx` (1.135), `Branding.tsx` (1.134), `web/lib/api.ts` (1.108), `bulk.ts` (1.084), `pdf/finalize.ts`
(1.064), `identity/kyc.ts` (1.063), `sdk-node/index.ts` (1.061), `webhooks.ts` (1.055), `jobs.ts` (1.042),
`agreements/negotiations.ts` (1.037), `oauth.ts` (1.031).

### 0.2 Lenguajes y herramientas

TypeScript (454 `.ts`, 89 `.tsx`, 4 `.mts`), JavaScript (55 `.mjs`, 28 `.js`), SQL (124), Bash (12), Python (6),
Terraform (1), unidades de systemd (8). Node ≥ 22 (acá 22.22.1), pnpm 9.15.9 con workspace (`apps/*`, `packages/*`,
`integrations`). Scripts de instalación bloqueados salvo `esbuild` y `pkcs11js`.

Formato y lint: Prettier 3.3.3 (ancho 150, sólo TS/JS), ESLint 9 con typescript-eslint y react-hooks (errores en
cero, tope de 2 avisos). Trinquete propio (`scripts/check-calidad.mjs`) que impide que suban `any`, `catch` vacíos,
`console` en la API, `TODO` sin fecha y `@ts-ignore`.

Herramientas de seguridad instaladas en esta máquina: semgrep, gitleaks, trivy, osv-scanner, terraform, gh. No hay
Docker, `psql` ni `knip`.

### 0.3 Paquetes y dependencias directas

| Paquete | Depende de (runtime) |
|---|---|
| `@calasign/api` | fastify 5 (+ cookie, helmet, multipart, rate-limit, static), pg, @electric-sql/pglite, zod, zod-to-json-schema, pino, nodemailer, node-forge, qrcode, @aws-sdk/client-kms y client-s3, @anthropic-ai/sdk, @modelcontextprotocol/sdk, @node-saml/node-saml, tsx; internos: pdf, shared, xades |
| `@calasign/web` | react 18, react-dom, react-router 7 (era react-router-dom 6 hasta el 2-Dic-2026), pdfjs-dist 4.10, @fontsource/dancing-script; interno: shared |
| `@calasign/pdf` | pdf-lib, @pdf-lib/fontkit, @signpdf/*, pkijs, asn1js, @peculiar/x509, pdfjs-dist, reflect-metadata; interno: shared |
| `@calasign/xades` | xml-crypto, @xmldom/xmldom |
| `@calasign/firmador` | node-forge, pdf-lib; opcional: pkcs11js (nativo) |
| `@calasign/shared` | zod |
| `@calasign/sdk` | ninguna en runtime |
| `@calasign/integrations` | sólo de build (esbuild, pdf-lib, zod, MCP SDK) |
| raíz (dev) | eslint, prettier, tsx, typescript-eslint, @aws-sdk/client-kms y client-ssm, xml-crypto, MCP SDK |

Excepciones ya registradas: un override de `body-parser` y un advisory ignorado en `pnpm audit`
(`GHSA-mrhx-c7xc-m3w5`); las vulnerabilidades abiertas de osv están en `seguridad-y-cumplimiento.md` §5.1.

### 0.4 Puntos de entrada

| Entrada | Archivo | Notas |
|---|---|---|
| API HTTP | `apps/api/src/server.ts` → `app.ts` | Puerto 4000. Fuera de producción aplica migraciones al arrancar y corre el worker en el mismo proceso (`WORKER_INLINE`) |
| Worker | `apps/api/src/worker.ts` | Proceso aparte en producción; `WORKER_CONCURRENCY` (4), `WORKER_WEBHOOK_TENANT_CAP` (2), `SERVED_CELLS` |
| Migraciones | `apps/api/src/migrate.ts` | `pnpm --filter @calasign/api migrate` |
| Web | `apps/web/index.html` → `src/` | Vite; en dev y producción la sirve la propia API desde `apps/web/dist` (`spa.ts`) |
| Firmador | `packages/firmador/src/cli.ts` | CLI y binario SEA para Linux y Windows (`build/build-sea.mjs`) |
| Integraciones | `integrations/build.mjs` | Genera `apps/web/public/integrations/` (no versionado) |
| SDKs | `packages/sdk-node/src/index.ts`, `sdks/python/calasign/` | API pública para terceros |
| Servidor MCP | `apps/api/src/modules/mcp/` | Rutas `/mcp` dentro de la API |

Superficie HTTP: unas 140 rutas registradas con literal (`/v1/*` en su mayoría, más `/oauth/*`, `/.well-known/*`,
`/mcp`, `/healthz`, `/internal/health`). Rutas de desarrollo que hay que confirmar apagadas fuera de `local` en la
Fase 5: `/dev/mailbox`, `/dev/retention`, `/dev/kms-mock`, `/dev/dns-stub`. El contrato vigente es
`GET /v1/openapi.json`, y un test (`openapi-contract.test.ts`) exige que cada ruta registrada figure ahí.

Módulos de la API (`apps/api/src/modules/`, 67 archivos sueltos y 10 carpetas): núcleo de sobres y firma
(`envelopes`, `signing`, `participants`, `templates`, `reminders`, `jobs`), acceso (`auth`, `sessions`, `access`,
`teams`, `oauth`, `identity/` con KYC, SSO y SCIM), evidencia (`evidence`, `evidence-seal`, `custody`, `verify`,
`certsign`), integraciones (`webhooks`, `crm/`, `connectors/`, `mcp/`, `storage-export`, `telegram`, `lowcode`),
acuerdos e IA (`agreements/`, `ai/`), cobro (`billing/`), datos (`data/` con BYOK, celdas y archivo), marca blanca
(`white-label/`, `branding`, `custom-domains`).

### 0.5 Bases de datos y almacenamiento

| Recurso | Local y tests | Dev (`dev.calasign.com`) | Configuración |
|---|---|---|---|
| Base | PGlite embebido en `var/pglite` | PostgreSQL en el mismo EC2 | `DATABASE_URL`, `DB_POOL_MAX` |
| Archivos | Disco, `var/blobs` | S3 versionado, SSE-KMS | `STORAGE_DRIVER`, `S3_BUCKET`, `S3_PREFIX` |
| Clave del sello | PEM autogenerado en `var/keys` | AWS KMS | `KMS_KEY_ID`, `SEAL_KEY_FILE`, `SEAL_CHAIN_FILE` |
| Cifrado de campos | `var/secret.key` | SSM (`SECRET_KEY`) | AES-256-GCM en `lib/util.ts` |
| Custodia de certificados | `SECRET_KEY` | KMS simétrica | `CUSTODY_KMS_KEY_ID` |
| Cola de trabajos | Tabla `jobs` (`FOR UPDATE SKIP LOCKED`) | Igual | Colas `notify`, `finalize`, `webhook`, `bulk`, `platform`, `agreements` |

Todo el acceso a la base pasa por `apps/api/src/infra/db.ts` (un pool de `pg` o PGlite detrás de la misma interfaz).
Multi-tenant en tablas compartidas con `tenant_id`; celdas regionales (`CELLS`, `DEFAULT_CELL`, `SERVED_CELLS`).
`envelope_events` y `account_audit_log` son de sólo agregar, por trigger.

### 0.6 Trabajos programados

| Qué | Dónde | Cuándo |
|---|---|---|
| Barrido del worker (`sweep` en `modules/jobs.ts`): vencimientos, recordatorios, retención, purgas, renovación de sellos de archivo | En cada tick del worker | Continuo |
| QA nocturno (`scripts/qa-nocturno.sh`: `qa.sh --e2e`, SAST, DAST) | Timer de usuario `calasign-qa`, worktree `~/cala/calasign-qa` | 03:30 |
| Mantenimiento con agente (`scripts/mantenimiento.sh`) | Timer de usuario `calasign-mantenimiento`, worktree `~/cala/calasign-mant` | 07:30 (parado desde el 17-Nov por la sesión vencida) |
| Backup de Postgres a S3 | Host dev, `calasign-backup.timer` | Diario y en cada deploy |
| Parches de seguridad del sistema | Host dev, `calasign-security-updates.timer` | Programado |

### 0.7 Servicios externos

Todos opcionales y apagados sin su variable; el detalle de qué dato recibe cada uno está en
[`PROVEEDORES.md`](PROVEEDORES.md).

| Grupo | Servicios | Variables |
|---|---|---|
| AWS | S3, KMS (sello, custodia, BYOK del cliente), SES por SMTP, SNS (rebotes), SSM | `AWS_REGION`, `S3_*`, `KMS_KEY_ID`, `CUSTODY_KMS_KEY_ID`, `BYOK_PLATFORM_PRINCIPAL`, `SMTP_URL`, `SES_*` |
| Sello de tiempo | TSA RFC 3161 (por defecto `freetsa.org`) | `TSA_URL`, `TSA_REQUIRED` |
| Mensajería | WhatsApp Cloud API (Meta), Twilio (SMS), Telegram | `WHATSAPP_*`, `TWILIO_*`, `TELEGRAM_*` |
| Identidad | Veriff, Truora; SSO OIDC y SAML del cliente | `VERIFF_*`, `TRUORA_*`, `IDV_*` |
| Cobro | Stripe, Mercado Pago | `STRIPE_*`, `MP_*`, `PAYMENTS_MOCK_ENABLED` |
| IA | Anthropic (o mock) | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `AI_*` |
| CRM y ERP | HubSpot, Salesforce, Zoho CRM y Bigin, Pipedrive, RD Station, Kommo, Siigo, Alegra, Dynamics 365 | `HUBSPOT_*`, `SALESFORCE_*`, `ZOHO_*`, `PIPEDRIVE_*`, `RDSTATION_*`, `KOMMO_*`, `SIIGO_*`, `ALEGRA_*`, `DATAVERSE_*` |
| RR. HH. y contratos | BambooHR, HiBob, Factorial, Ironclad, Juro | `BAMBOOHR_*`, `HIBOB_*`, `FACTORIAL_*`, `IRONCLAD_*`, `JURO_*` |
| Archivos | Google Drive, Dropbox, Box, OneDrive y SharePoint (Graph) | `GOOGLE_*`, `DROPBOX_*`, `BOX_*`, `MS_*` |
| Firma con certificado | CA de Calasign y conectores CSC v2 | `CALASIGN_CA_*`, `CSC_CONNECTORS` |
| Anti-abuso y DNS | Cloudflare Turnstile; DNS sobre HTTPS (Google, Cloudflare) para verificar dominios | `TURNSTILE_*` |
| Destinos que elige el cliente | Webhooks, pasos HTTP de workflows, documentos por URL | Protegidos por `assertPublicDestination` (SEG-31) |

La API lee unas 185 variables de entorno: `apps/api/src/config.ts` concentra las generales y otros 21 archivos leen
`process.env` directo (proveedores de CRM, conectores, identidad, IA, celdas, KMS). Ese reparto es un punto a revisar
en la Fase 2.

### 0.8 Infraestructura (`infra/dev`)

Un solo entorno, dev, en la cuenta `calasign-sandbox` (us-east-1): un EC2 con Postgres y Caddy (TLS, dominios
propios bajo demanda), bucket S3, clave KMS del sello, parámetros SSM, rol IAM de la instancia, security group, EIP,
alarma de backup por SNS. Sin SSH (acceso por SSM). No hay infraestructura de producción en el repo.

`infra/dev/terraform.tfstate` y su backup existen en disco pero no se versionan (`.gitignore`) y no aparecen en el
historial de git.

### 0.9 Tests y controles que ya existen

| Capa | Comando | Medida documentada |
|---|---|---|
| Typecheck de 7 paquetes | `qa.sh` | 0 errores |
| Unit e integración de la API | `vitest run` en `apps/api` | 954 tests, ~3 min 40 s |
| Unit de pdf, xades, firmador, sdk-node, integraciones | `qa.sh` | ~260 tests |
| e2e contra una API efímera | `qa.sh --e2e` | 23 suites, ~5 min |
| Web en navegador | `qa.sh --web` | 25 tests en Chromium, 22 más en WebKit |
| Mutación | `scripts/mutacion.sh` | Piso por paquete: pdf 38, api 95, sdk 96 |
| SAST | `scripts/sast.sh` | Semgrep (reglas propias y públicas), gitleaks sobre todo el historial, osv-scanner, Trivy sobre `infra/` |
| DAST | `scripts/dast.sh` | OWASP ZAP contra la API efímera y pasivo contra dev |
| Aislamiento entre organizaciones | `tenant-isolation-routes.test.ts` | Recorre todas las rutas registradas |
| Hook de pre-commit | `scripts/hooks/pre-commit` | Secretos, trinquete, Prettier, ESLint, `bash -n` |

No hay medición de cobertura configurada (ningún `coverage` en las configuraciones de Vitest).

### 0.10 Estado de git y del entorno de trabajo

- `main` en `70187ce`, igual que `origin/main` al empezar. Sin cambios locales salvo `pendientes.txt` sin versionar
  (notas del usuario; no se toca).
- 15 worktrees de agentes en `.claude/worktrees/` con sus ramas `worktree-agent-*`, 16 ramas `mant/2026-11-NN` y una
  rama `oauth-docs`. No se tocan: ver [§3](#3-requiere-decisión).
- `var/` (no versionado) tiene datos locales, claves de desarrollo y `var/pglite.broken-20261021`.
- El último QA nocturno (28-Nov 03:32, sobre `3d46500`) terminó en rojo por las fechas fijas de `e2e-ai`; el commit
  `70187ce` lo corrige.

---

## 1. Línea base

Corrida de `./scripts/qa.sh --e2e` sobre `70187ce` en el worktree de la auditoría, antes de cualquier cambio.

| Corrida | Commit | Resultado |
|---|---|---|
| Línea base, 28-Nov-2026 12:58 | `70187ce` | **Verde en 1.082 s.** Typecheck de los 8 proyectos, Prettier, ESLint, trinquete, códigos de error, `pnpm audit`, SAST (Semgrep y gitleaks), Vitest de pdf, xades, firmador, sdk-node y api, integraciones, las 23 suites e2e, los dos SDKs contra la API, build de la web y Playwright |
| Después de la Fase 1, 28-Nov-2026 13:19 | borrados de §2.1 | **Verde en 1.038 s**, los mismos pasos. Vitest: api 1.382 tests en 124 archivos, pdf 202, firmador 29, xades 12, sdk-node 42 (4 salteados, los que piden red); Playwright 25 |
| Estado final de la rama, 28-Nov-2026 23:38 | todos los fixes de §2 | **Verde en 1.051 s**, los mismos pasos. Vitest: api 1.435 tests, pdf 237, firmador 31, xades 20, sdk-node 44 (4 salteados); las 23 suites e2e, los dos SDKs contra la API y Playwright. Mutation testing (corrido antes de los tres últimos arreglos): api 95,82 (piso 95), pdf 38,93 (piso 38), sdk 97,47 (piso 96). DAST activo local: sin alertas de riesgo alto |

El trinquete en la línea base: 1.163 `any`, 109 `catch` vacíos, 2 `console` en la API, 1 `TODO` sin fecha, 0
`@ts-ignore`. No hay cobertura medida (ver D-7).

---

## 2. Hallazgos

Formato de cada fila: `archivo:línea` · severidad (crítico, alto, medio, bajo) · qué pasa · fix aplicado o
recomendado · test que lo reproduce. Las líneas son las de `70187ce`.

### 2.0 Todos los hallazgos, por severidad

Dentro de cada severidad van primero los que esperan una decisión, después los no corregidos y al final los
corregidos. El detalle de cada uno (escenario, fix, test) está en la sección de su bloque. Lo marcado «2.ª pasada»
figuraba como no corregido en su bloque y se corrigió después (§2.10).

| # | Severidad | Estado | Dónde | Qué | Detalle |
|---|---|---|---|---|---|
| F2-34 | **crítico** | corregido | `inspect.ts:108` (carga con pdf-lib), `revisions.ts:845-858` (`readXrefStream`) | Un PDF de 713 bytes tumbaba el proceso | §2.5 |
| F2-44 | **alto** | corregido (§2.16) | `revisions.ts:1063-1064`, `:1011`, `:962-967`, `:1072-1074` | Tres formas de modificar un PDF después de una firma que el detector da por inocuas | §2.5 |
| F2-93 | **alto** | mitigado (§2.16); el resto, D-18 | `scripts/mantenimiento.sh:103-110,135,141,149,157`, `scripts/mantenimiento/prompt.md` | El mantenimiento automático sube a `origin/main` y despliega sin revisión humana, y el control que lo valida corre código que el propio agente pudo cambiar | §2.9 |
| F2-1 | **alto** | corregido | `lib/redact.ts:74-79` (`maskEmails`) y `notifications/outbound.ts:74-80` (`scrubPii`) | Bloqueo del proceso sin autenticación | §2.2 |
| F2-11 | **alto** | corregido | `identity/sso.ts:425,464` (correo que manda el IdP), `identity/scim.ts:659` (alta SCIM), `agreements/workflows.ts:732,1704` | Bloqueo del proceso con un correo armado | §2.3 |
| F2-23 | **alto** | corregido | `custody.ts:26-35` (`parseP12`, `POST /v1/certificates`) | Un `.p12` de 1,4 KB bloqueaba la API más de una hora | §2.4 |
| F2-35 | **alto** | corregido | `pki.ts:300` (`statusFromOcsp`) | Un OCSP «good» forjado tapaba una revocación | §2.5 |
| F2-36 | **alto** | corregido | `validate.ts:390-398` | Bloqueo del validador público con un PDF sin firmas | §2.5 |
| F2-37 | **alto** | corregido | `sanitize.ts:299` (`regenerateAppearances`) | Un campo de formulario multilínea largo bloqueaba la API | §2.5 |
| F2-38 | **alto** | corregido | `images.ts:23-27` (`assertPngSize`) | Un PNG animado de 524 bytes ocupaba 1 GB y bloqueaba 5 s | §2.5 |
| F2-39 | **alto** | corregido | `sanitize.ts:248,424` | Lo que ve el firmante no era lo que se sellaba (SEG-05) | §2.5 |
| F2-66 | **alto** | corregido | `packages/shared/src/agreements-engine.ts:696` (`parseLocaleNumber`) | Un «número» de 80.000 caracteres bloqueaba la API 8 s; con 1 MB, unos 24 minutos (extrapolado) | §2.7 |
| F2-72 | **alto** | corregido | `bulk.ts:219,257-262` (`csvToRows`) | Un CSV de envío masivo con un millón de columnas bloqueaba la API | §2.8 |
| F2-73 | **alto** | corregido | `logic.ts:35-50` (`validateLogic`) | 500 campos número con la misma etiqueta y fórmulas largas eran 8,6 s | §2.8 |
| F2-85 | **alto** | corregido | `packages/xades/src/index.ts:499-528` (`verifyXml`) | Verificar un XML con muchas referencias bloqueaba la API decenas de segundos | §2.9 |
| F2-86 | **alto** | corregido | `packages/shared/src/agreements-engine.ts:510-592` (`renderTemplate`) | Una plantilla de 43 bytes bloqueaba la API 20 s | §2.9 |
| F2-5 | medio | corregido (§2.16) | `infra/evidence.ts:30-40` | El hash de la cadena no cubre `actor_label` | §2.2 |
| F2-16 | medio | corregido (§2.16) | `oauth.ts:554-665` (canje de código y de refresh) contra las revocaciones: `oauth.ts:128-130`, `:864-881`, `:972-992`, `teams.ts:1234-1243`, `auth.ts:294`, `sessions.ts:138`, `member-access.ts:72` | Una revocación no alcanza a los tokens que se están emitiendo en ese instante | §2.3 |
| F2-17 | medio | corregido (§2.16) | `identity/providers.ts:148-157,259` con `identity/kyc.ts:186,404-415` | Abandonar la página del proveedor de identidad consume un intento del firmante | §2.3 |
| F2-26 | medio | corregido (§2.16) | `jobs.ts:137-140,585` contra `envelopes.ts:460` | Un sobre que no se puede sellar queda en `finalizing` para siempre | §2.4 |
| F2-45 | medio | corregido (§2.16) | `pki.ts:219,425` | Las CRL reales de más de ~50 KB no se pueden leer | §2.5 |
| F2-57 | medio | corregido (§2.16) | `infra/queue.ts:225-238`, `worker.ts:30`, `webhooks.ts:38-41` | Una organización con webhooks lentos ocupa todos los workers | §2.6 |
| F2-95 | medio | requiere decisión (D-18) | `integrations/claude-code/plugin/commands/send.md:3`, `status.md:3` | El plugin de Claude Code trae `curl` preautorizado y lee texto de PDFs y respuestas de la API con asuntos y nombres de terceros: una inyección de instrucciones en ese contenido podría… | §2.9 |
| F2-12 | medio | corregido | `identity/sso.ts:810` (`GET /v1/auth/sso/start`, `login_hint`) | La misma expresión, **sin autenticación**: el tope es el de las cabeceras de Node (16 KB), unos 0,6 s de proceso bloqueado por pedido, con 30 pedidos por minuto por IP | §2.3 |
| F2-13 | medio | corregido | `teams.ts:1302-1311` (`POST /v1/me/2fa/disable`) y `:1324-1330` (`POST /v1/me/2fa/recovery-codes`) | El código de la 2FA se podía probar sin cupo por cuenta | §2.3 |
| F2-14 | medio | corregido | `identity/scim.ts:275-296` (`applyUserAttrs`) y `:218` (`assertVerifiedDomain`) | PATCH y PUT de un usuario SCIM cambiaban el correo sin validar el formato | §2.3 |
| F2-40 | medio | corregido | `incremental.ts:185-188,202`, `finalize.ts:485-491` | Los textos del diccionario de firma iban sin escapar | §2.5 |
| F2-41 | medio | corregido | `validate.ts:453-456` | Un sello de tiempo de documento firmado por cualquiera salía «De confianza» | §2.5 |
| F2-42 | medio | corregido | `pki.ts:180,203` (`fetchOcsp`, `fetchCrl`) | Sin tope de URLs de OCSP y CRL por certificado | §2.5 |
| F2-46 | medio | corregido (2.ª pasada) | `ltv.ts:91-102` | Al llevar un sello a B-LT, cualquier respuesta OCSP «successful» se incrusta sin verificar firma, serial ni estado, y el certificado se da por cubierto: no se prueba la CRL ni se informa… | §2.5, §2.10 |
| F2-47 | medio | corregido (2.ª pasada) | `sanitize.ts:428-434` | Una anotación que no es un campo, marcada «no ver en pantalla» e «imprimir» (`/F 36`), sobrevive al saneamiento: el firmante no la ve y el PDF sellado impreso sí la muestra | §2.5, §2.10 |
| F2-48 | medio | corregido (2.ª pasada) | `stream-budget.ts:78-88`, `text-budget.ts:57-63` | Un stream comprimido que termina en un bloque dañado no descuenta del tope de descompresión: 20 streams en 2,45 MB ocupan 6,9 s (medido por el revisor); con el máximo de subida serían… | §2.5, §2.10 |
| F2-49 | medio | corregido (2.ª pasada) | `sanitize.ts:754-784` (`closeMarkedContent`) | El tope de 32 MB es por formulario y no por documento: un PDF de 3 KB con 6 formularios ocupa 8,9 s del worker de sellado (medido por el revisor) | §2.5, §2.10 |
| F2-55 | medio | corregido | `experience.ts:213-215`, migración `0013` (`ON DELETE CASCADE`) | Una corrección que quitaba al pagador borraba el cobro ya pagado | §2.6 |
| F2-62 | medio | corregido | `ai/heuristics.ts:65-81` | Detección de campos: un rótulo larguísimo bloqueaba el hilo | §2.7 |
| F2-63 | medio | corregido | `connectors/providers.ts:392,399,245` | El regex de correo cuadrático seguía en los conectores de CLM | §2.7 |
| F2-64 | medio | corregido | `crm/providers.ts:876-885` (`findByIdentification`) | Un número de documento sin letras ni números vinculaba el contrato a un cliente cualquiera del ERP | §2.7 |
| F2-74 | medio | corregido | `templates.ts:747-767` (`planFromTemplate`) | El prellenado no tiene tope de claves y cada una recorría todos los campos dos veces: 50.000 claves (1,2 MB) contra una plantilla de 500 campos eran 3,2 s | §2.8 |
| F2-75 | medio | corregido | `custom-domains.ts:443-447`, `white-label/routes.ts:686-692`, `data/sso-domains.ts:143-147` | Un «verificar» manual que fallaba mantenía verificado para siempre un dominio perdido | §2.8 |
| F2-76 | medio | corregido | `white-label/routes.ts:731` | El alta de un dominio de correo generaba la clave DKIM (RSA de 2.048 bits) de forma sincrónica: unos 80 ms de hilo ocupado por pedido (hasta 330), para todas las organizaciones | §2.8 |
| F2-78 | medio | corregido (2.ª pasada) | `experience.ts:928-954,373-375` | Reenviar la copia final y corregir canales no tienen espera ni tope | §2.8, §2.10 |
| F2-79 | medio | corregido (2.ª pasada) | `signature-handoff.ts:201-218` | El pase de firma por SMS o WhatsApp no tiene tope por organización | §2.8, §2.10 |
| F2-87 | medio | corregido | `packages/xades/src/index.ts:326,460,479,510` | El parser de XML escribía en el log el contenido del XML ajeno | §2.9 |
| F2-91 | medio | corregido | `packages/firmador/src/sources/pkcs11.ts:43-50` | El Firmador cargaba un módulo nativo desde cualquier `node_modules` de las carpetas superiores | §2.9 |
| F2-18 | bajo | corregido (§2.16) | `identity/kyc.ts:379,575,874` | Mientras el proveedor responde «en revisión», la consulta que hace la página del firmante cada 5 s renueva `updated_at`, y la verificación no vence nunca por tiempo mientras la pestaña… | §2.3 |
| F2-27 | bajo | corregido (§2.16) | `evidence.ts:149-151` (`DELETE /v1/certificates/:id`) | Borrar un certificado de la organización le quita el sello de empresa a los sobres ya enviados que lo usaban, sin dejar un evento en la evidencia de esos sobres: se completan sin el… | §2.4 |
| F2-28 | bajo | corregido (§2.16) | `attachments.ts:117-128` | Quitar un adjunto no deja evento: la línea de tiempo dice que el firmante subió un archivo con hash X, nada dice que lo quitó, y el PDF final no lo trae | §2.4 |
| F2-33 | bajo | corregido (§2.16) | `retention.ts:213-233` | La pasada de archivos huérfanos corre en cada barrido (cada 30 s) y recorre `files` y `documents` enteras: `documents.file_id`, `template_documents.file_id`, `agreements.file_id` y… | §2.4 |
| F2-69 | bajo | corregido (§2.16) | `agreements/retention.ts:103-106`, `negotiations.ts:574` | La purga de una negociación deja texto negociado | §2.7 |
| F2-96 | bajo | requiere decisión (D-18) | `integrations/office/src/auth.js:14-17,46,70`, `integrations-static.ts:14-44` | El complemento de Office guarda un token de larga vida en `localStorage` del mismo origen que la consola, y sus páginas tienen una CSP más laxa | §2.9 |
| F2-99 | bajo | requiere decisión (D-18) | `infra/dev/main.tf:34,157-165,232-240`, `packages/firmador/src/cli.ts:34,38` | Infraestructura de dev: el rol de la instancia (que usa la app) puede crear objetos en `backups/`, y un dump con fecha futura saldría como «el último»; `SECRET_KEY` queda en claro en el… | §2.9 |
| F2-7 | bajo | no corregido | `infra/db.ts:83-96` | Dentro de `session()`, `tx()` abre la transacción en otra conexión del pool, no en la de la sesión | §2.2 |
| F2-9 | bajo | no corregido | `infra/evidence.ts:40,54` con `lib/util.ts:128-138` | El hash se calcula con `canonicalJson(data)` y se guarda `JSON.stringify(data)` | §2.2 |
| F2-20 | bajo | no corregido | `identity/sso.ts:477,532-534` | Dos ingresos SSO simultáneos del mismo usuario nuevo: el segundo choca con el índice único del correo y vuelve a la pantalla de ingreso con error | §2.3 |
| F2-29 | bajo | no corregido | `jobs.ts:743-747`, `certsign.ts:301-304,821-825` | Si el `COMMIT` falla del lado del cliente después de que Postgres confirmó (conexión cortada), el `catch` borra el archivo recién subido aunque la fila ya lo referencia: un sobre… | §2.4 |
| F2-30 | bajo | no corregido | `certsign.ts:745,768,826`, `jobs.ts:752`, `attachments.ts:29-36,110` | Archivos que se borran después del commit con el error tragado y sin anotarse para reintentar: si el borrado falla, queda para siempre una copia del documento (o del adjunto, que puede… | §2.4 |
| F2-31 | bajo | no corregido | `envelopes.ts:173-181`, `envelope-oneshot.ts:346-347` | `Idempotency-Key`: si algo falla después de confirmar la creación del sobre (la lectura final del detalle), la clave se libera y el reintento crea y envía un segundo sobre, con… | §2.4 |
| F2-94 | bajo | no corregido | `apps/web/src/lib/embed.ts:7,22,45`, `integrations/connectors/pipedrive/send.js:144` | El token de firma (modo embebido) y el JWT de Pipedrive se usan como nombre de clave en `sessionStorage` | §2.9 |
| F2-97 | bajo | no corregido | `packages/shared/src/integrations.ts:106-246` (`wildcardOriginOk`) | La lista de sufijos públicos no cubre mercados propios: acepta `https://*.com.do`, `*.com.hn`, `*.gob.do`, `*.com.gt`, `*.co.cr` como orígenes para embeber | §2.9 |
| F2-98 | bajo | no corregido | `packages/firmador/build/build-sea.mjs:29-45` | El build del Firmador descarga `node` sin verificar el checksum; es el binario que reciben los firmantes | §2.9 |
| F2-100 | bajo | no corregido | `agreements-engine.ts:945-960` (`diffWords`) | Comparar dos versiones con 5.000 palabras distintas por lado ocupa 0,6 s | §2.9 |
| F2-101 | bajo | no corregido | `packages/xades/src/index.ts`, `evidence.ts:195` | Residual de F2-85: un XML de 5,5 MB con una sola referencia cuesta unos 8 s (parseo y canonicalización de la librería) | §2.9 |
| F2-2 | bajo | corregido | `lib/redact.ts:92-93` (`redactSegments`) | Copiaba todos los segmentos anteriores en cada vuelta: cuadrático en una ruta con miles de `/` (34 ms con 15 KB) | §2.2 |
| F2-3 | bajo | corregido | `lib/util.ts:49-55` (`verifyPassword`) | Con un hash guardado con la clave vacía (`scrypt$N$r$p$sal$`), scrypt devolvía 0 bytes y comparar dos vacíos daba `true`: **cualquier contraseña verificaba**. Con partes faltantes o… | §2.2 |
| F2-4 | bajo | corregido | `infra/cells.ts:99-110` (`parseCells`) | `DEFAULT_CELL` no se validaba y va literal al SQL de los barridos (`servedCellsSql`, línea 223) | §2.2 |
| F2-6 | bajo | corregido (2.ª pasada) | `infra/db.ts:74-79` | Si el `ROLLBACK` falla, la conexión vuelve al pool sin descartarse y puede quedar con una transacción abortada | §2.2, §2.10 |
| F2-8 | bajo | corregido (2.ª pasada) | `infra/storage.ts:173-180` | El borrado definitivo en S3 lista las versiones una sola vez e ignora `IsTruncated`: con más de 1.000 versiones bajo el prefijo quedarían sin borrar | §2.2, §2.10 |
| F2-15 | bajo | corregido | `identity/scim.ts:846,854` (PATCH de grupo) | El nombre del grupo se guardaba con `String(valor)` sin validar: `null` quedaba como «null», un objeto como «[object Object]», y vacío como vacío | §2.3 |
| F2-19 | bajo | corregido (2.ª pasada) | `teams.ts:531-566` (invitar) | Si el envío del correo falla, la ruta responde 500 después de haber revocado la invitación anterior y creado la nueva: el link viejo ya no sirve, nadie tiene el nuevo y la auditoría no… | §2.3, §2.10 |
| F2-21 | bajo | corregido (2.ª pasada) | `identity/scim.ts:44-45` (filtro SCIM) | El filtro, ya con tope de 512 caracteres, cuesta unos 60 ms de proceso por pedido con 512 espacios | §2.3, §2.10 |
| F2-24 | bajo | corregido | `download-evidence.ts:38-48` | Una descarga explícita del firmante en un sobre **rechazado** agregaba `document.downloaded` a la evidencia, después de `recipient.declined` | §2.4 |
| F2-25 | bajo | corregido | `jobs.ts:762` (`finalizeGaveUp`) | El mensaje de error de una finalización fallida iba crudo a `envelope_events.data.error`, que no se puede editar y que la organización ve en la actividad del sobre | §2.4 |
| F2-32 | bajo | corregido (2.ª pasada) | `jobs.ts:137-140` | Si el worker muere justo después de registrar un `InvalidPdfError`, el reintento agrega un segundo `envelope.finalize_failed` y manda un segundo correo | §2.4, §2.10 |
| F2-43 | bajo | corregido | `sanitize.ts:218,224,860` | `push(...arreglo)` con un arreglo de más de ~125.000 elementos tira `RangeError`, que no es un error tipado: un PDF con un `/Annots` o cualquier arreglo de ese tamaño daba 500 | §2.5 |
| F2-50 | bajo | corregido (2.ª pasada) | `validate.ts:125-142,155`, `:516-519` | El validador no marca como débil una firma RSA-PSS con SHA-1 (el hash va en los parámetros) ni mira el uso de clave del firmante: una firma hecha con el certificado de una TSA sale de… | §2.5, §2.10 |
| F2-51 | bajo | corregido (2.ª pasada) | `sanitize.ts` (`stripActiveContent`) | Residuos que pdf.js no ejecuta: `/Names /AlternatePresentations` y `/Renditions`, enlaces `javascript:` y `file:`, `/PA` con Launch, `/URI /Base` | §2.5, §2.10 |
| F2-52 | bajo | corregido | `webhooks.ts:211` (`postToCustomerUrl`) | Un byte NUL en la respuesta del receptor hacía fallar el guardado de la respuesta (Postgres no lo acepta) después de que el webhook había salido bien: la entrega se repetía hasta 8 veces… | §2.6 |
| F2-53 | bajo | corregido | `notify-integrations.ts:209-213,225`, `webhooks.ts:989` | Tres consultas con `WHERE id = $1` sin `tenant_id` | §2.6 |
| F2-54 | bajo | corregido | `webhooks.ts:518-520` | El chequeo de permisos de las integraciones se marcaba hecho antes de hacerlo: si la consulta fallaba, durante 60 s ese proceso seguía entregando a una integración que había perdido permisos | §2.6 |
| F2-56 | bajo | corregido | `billing/providers.ts:104,158,249,324` | Un 200 del proveedor que no es JSON (un proxy, una página de mantenimiento) se tomaba como un checkout creado sin id ni URL: el cobro quedaba «con checkout creado» y el firmante recibía… | §2.6 |
| F2-58 | bajo | corregido | `webhooks.ts:779`, `notify-integrations.ts:156,248` | En las entregas de webhooks y en la prueba de un aviso a canales, el error «resuelve a una dirección interna» se distinguía del de un nombre inexistente: quien administra webhooks podía… | §2.6 |
| F2-59 | bajo | corregido | `payments.ts:707,763`, `subscriptions.ts:255,283,298,349` | El mensaje crudo del proveedor de pagos llegaba al cliente, también al firmante sin sesión: podía traer detalle de la cuenta de la plataforma o el nombre de una variable de entorno… | §2.6 |
| F2-60 | bajo | corregido | `payments.ts:299-332,691-698` | Una sesión de Stripe que la cuenta ya no conoce (404, p | §2.6 |
| F2-61 | bajo | corregido (2.ª pasada) | `webhooks.ts:160,177` y quienes lo usan (`crm/index.ts:766`, `agreements/workflows.ts:864`, descarga de documentos por URL) | Lo que quedó de F2-58. El mismo mensaje «resuelve a una dirección interna» sigue llegando al cliente en el CRM, los pasos HTTP de workflows y la descarga de documentos por URL, donde… | §2.6, §2.10 |
| F2-65 | bajo | corregido | `ai/heuristics.ts:443` (`mockMetadata`) | El regex de montos del proveedor de IA simulado era cuadrático sobre una corrida de dígitos (50.000: 8 s) | §2.7 |
| F2-67 | bajo | corregido | `mcp/index.ts:736-751` | Si fallaba la auditoría del link de descarga que crea un agente, el link quedaba creado sin registro y sin una línea en el log | §2.7 |
| F2-68 | bajo | corregido | `webforms.ts:462-465` | Un `UPDATE` de formularios web con `WHERE id = $1` sin `tenant_id` (no explotable: el id sale de una fila ya filtrada) | §2.7 |
| F2-70 | bajo | corregido (2.ª pasada) | `negotiations.ts:994-996` | Una cláusula propuesta por la contraparte puede traer variables (`{{interno.margen}}`) o marcas de firma: si el remitente la acepta, el documento muestra datos que la plantilla no… | §2.7, §2.10 |
| F2-71 | bajo | corregido (2.ª pasada) | `mcp/index.ts:1025-1030` | `/mcp` lee y parsea hasta 14,7 MB de cuerpo antes de autenticar (el tope general es 2 MB): 135 ms y 78 MB por pedido sin credencial, según la medición del revisor sobre una app mínima… | §2.7, §2.10 |
| F2-77 | bajo | corregido | `storage-export.ts:1247,1468,1707` | Lo que había quedado de F2-58 para la exportación a S3: el alta, la prueba y el error guardado de una conexión distinguían «resuelve a una dirección interna» de un nombre inexistente | §2.8 |
| F2-80 | bajo | corregido (2.ª pasada) | `white-label/routes.ts:724,434-440` | Sin tope de dominios de correo ni de sub-marcas por organización; el listado de sub-marcas hace unas 7 consultas por marca, sin paginar | §2.8, §2.10 |
| F2-81 | bajo | corregido | `apps/web/src/lib/api.ts:177-188` (`assertSafePath`) | El control que impide que un parámetro de la URL con `..` mande un pedido con sesión a otra ruta de la API se salteaba con un tabulador o un salto de línea (`.%09.`), que el navegador… | §2.9 |
| F2-82 | bajo | corregido | `EnvelopeExperience.tsx:11`, `EnvelopeEdit.tsx:77`, `Documents.tsx:808`, `integrations/office/src/taskpane.js:11` | Cuatro copias del regex de correo cuadrático (20.000 caracteres pegados: 1,4 s con la pestaña colgada) | §2.9 |
| F2-83 | bajo | corregido | `integrations/connectors/zapier/triggers/envelopeEvents.js:102`, `n8n/.../CalaSignTrigger.node.ts:161` | Los conectores de Zapier y n8n aceptaban cualquier POST a la URL del webhook si no tenían un secreto guardado | §2.9 |
| F2-84 | bajo | corregido | `integrations/connectors/n8n/nodes/GenericFunctions.ts:18-21` | El conector de n8n mandaba la API key a la URL base que tuviera la credencial, también `http://` o con una ruta | §2.9 |
| F2-88 | bajo | corregido | `packages/xades/src/index.ts:534-536` | Un certificado Ed25519 en la firma hacía fallar la verificación con un 500 | §2.9 |
| F2-89 | bajo | corregido | `packages/sdk-node/src/index.ts:1045`, `sdks/python/calasign/webhooks.py:41` | Con el secreto vacío (una variable de entorno sin definir), los dos SDK daban por válida una firma armada sin conocer nada | §2.9 |
| F2-90 | bajo | corregido | `sdks/python/calasign/client.py:234,320` | El SDK de Python seguía redirecciones reenviando la API key a otro host o de https a http | §2.9 |
| F2-92 | bajo | corregido | `packages/shared/src/white-label.ts:44` (`fillTemplate`) | `{{constructor}}` en un texto de la marca imprimía una función heredada | §2.9 |
| F2-10 | informativo | no corregido | `lib/totp.ts:80-87` | Los códigos de recuperación eligen cada carácter con `byte % 31`: los primeros 8 caracteres del alfabeto salen un 12 % más seguido | §2.2 |
| F2-22 | informativo | no corregido | `auth.ts:170` (login) | El login responde 429 `too_many_attempts` sólo para cuentas que existen: tras 10 intentos se sabe si un correo está registrado | §2.3 |

### 2.1 Fase 1: código muerto

**Cómo se buscó.** `knip` 5.43.6 con `pnpm dlx` (sin tocar el lockfile; con TypeScript 5.9.3, el del repo), con los
puntos de entrada de §0.4, los tests y los scripts. Cada candidato se verificó con `git grep` de palabra completa en
todo el repo (código, tests, scripts, docs). Aparte, a mano: exports de `packages/shared` (knip no los mira porque
salen por el índice del paquete), scripts sin referencia, tablas creadas que el código no nombra y variables de
entorno documentadas que nadie lee.

Resultado de knip: 0 archivos sin uso, 427 exports o tipos que nadie importa, 2 dependencias «sin uso» y 5 «sin
declarar». De los 427, 344 se usan dentro de su propio archivo (sobra el `export`, no el código) y 83 no se usan ni
ahí; de esos 83, 62 son las páginas de la web, que `App.tsx` carga por nombre con `lazy()`.

#### Borrado (evidencia: cero referencias en todo el repo)

| Qué | Dónde | Severidad | Evidencia y nota |
|---|---|---|---|
| `assertNotForbiddenRole` | `apps/api/src/modules/access.ts:369` | bajo | Copia sin uso del control de propietario que sí corre en `teams.ts:140`. El control sigue vigente |
| `rateLimitKey` | `apps/api/src/lib/ip.ts:235` | bajo | Envoltorio de `rateLimitIdentity`; `app.ts` y los tests llaman a esa directamente |
| `getLogoForPdf` | `apps/api/src/modules/branding.ts:47` | bajo | El certificado toma el logo de la marca en `jobs.ts:641` desde el commit `849be46`. De paso se va una consulta a `files` sin `tenant_id` (no era alcanzable) |
| `ingestLoad` | `packages/pdf/src/ingest-limit.ts:72` | bajo | Decía «para pruebas»; ningún test lo usa |
| `formatComputedLocal` | `apps/web/src/lib/logic.ts:49` | bajo | Sin llamadas |
| `DEV_BASE` | `apps/web/src/pages/developers/constants.ts:9` | bajo | Sin lecturas; el portal usa `BASE` |
| Alias de tipos `CertsignKey`, `ExperienceKey`, `SignerTextKey`, `TeamsKey`, `Config`, `CertLocale` | `apps/web/src/lib/i18n-*.ts`, `apps/api/src/config.ts:402`, `packages/pdf/src/i18n.ts:1` | bajo | Sin referencias; sólo tipos, sin efecto en ejecución |
| `packages/pdf/signed.pdf.sig0` | raíz del paquete | bajo | Firma PKCS#7 en DER (12.000 bytes) versionada en el primer commit; ningún archivo la nombra ni hay código que escriba `*.sig0`. Es un artefacto de una prueba manual. No contiene clave privada |

Efecto en el trinquete: `any` baja de 1.163 a 1.162 (`branding.ts`), baseline regenerado en el mismo commit.

#### Falsos positivos descartados

| Candidato de knip | Por qué se queda |
|---|---|
| 62 componentes de página de `apps/web/src/pages/` | `App.tsx:16` los carga con `lazy(() => load().then((m) => ({ default: m[name] })))` |
| `pdfjs-dist` en `packages/pdf` | Lo importa `src/pdfjs-worker.mjs`, que corre en un proceso aparte |
| `pg` «sin declarar» en `scripts/verificar-restauracion.mts` | Se carga con `createRequire` desde la API desplegada, a propósito |
| `vitest` en `test-support/`, `@stryker-mutator/api` en los `stryker.config.mjs` | Los resuelven los paquetes que los usan; el segundo es sólo un tipo en JSDoc |
| `ErrorSchema`, `PlanLimitDetailsSchema` (`openapi-schemas.ts`) | `named()` los registra por efecto y el OpenAPI los referencia por nombre |
| `findDates`, `mcpIdempotencyKey`, `openKey`, `setAiProviderForTests`, `setKmsClientFactory` | Los usan los tests por import de espacio de nombres; son la superficie de prueba |
| `formatDate` (`apps/web/src/lib/i18n.tsx:865`) | Sin llamadas hoy, pero `codigo-frontend.md` lo nombra como la función a usar para fechas |
| Tablas `video_*` | Ya las borra la migración `0017` |

#### Sin evidencia suficiente: no se toca

| Qué | Dónde | Por qué no |
|---|---|---|
| 344 símbolos exportados que sólo usa su propio archivo (la mayoría en la API, después la web y pdf) | varios | Sobra la palabra `export`, no el código. Quitarla son cientos de ediciones sin cambio de comportamiento. Recomendado como tarea aparte, porque con los exports ajustados knip detectaría el código muerto encadenado que hoy queda tapado |
| `ATTACHMENT_CONTENT_TYPES`, `BRAND_FONT_TYPES`, `BRAND_IMAGE_TYPES`, `SigningLogicField`, `BrandTemplateVariable` | `packages/shared/src/productivity.ts:22`, `white-label.ts:218-219` y `:40`, `scale.ts:265` | Nadie los importa. Las tres listas son tipos de archivo permitidos: se revisa en la Fase 3 si la API tiene su propia copia antes de decidir cuál queda |
| Otros 72 exports de `packages/shared` sin importadores | `packages/shared/src/` | Se usan dentro de su archivo para armar esquemas que sí se exportan |
| `tsx` como dependencia de desarrollo de la raíz | `package.json` | Los scripts usan el binario de `apps/api`, pero `scripts/dev-pki.mts` tiene `#!/usr/bin/env tsx` y puede correrse a mano desde la raíz |

#### Observaciones para las fases siguientes

- **`decryptBytes` no tiene llamadas en el código de producto** (`apps/api/src/lib/util.ts:118`; sólo tests). Las
  imágenes de documentos de identidad se guardan cifradas con `encryptBytes` (`identity/kyc.ts:800`) y nada las
  descifra. **Resuelto el 28-Nov-2026: es a propósito** (respuesta del usuario: «es a propósito, creo»; no hay un
  requisito escrito que lo confirme). Queda documentado en `VERIFICACION-IDENTIDAD.md` («Ciclo de vida») y en el
  comentario de `decryptBytes`: se conserva el hash como evidencia y la imagen sólo para un pedido formal.
- **Variables de entorno sin documentar**: unas 45 que el código lee no aparecen en README, `docs/` ni en el deploy
  (entre ellas `CELLS`, `HOST`, `PORT`, `REMINDERS_*`, `TELEGRAM_LINK_TTL_MINUTES`, `TRUORA_*_URL`,
  `TURNSTILE_VERIFY_URL`, `WORKFLOW_PUBLIC_STARTS_PER_TENANT_HOUR`; el resto son de los e2e). No hay ninguna
  documentada que el código no lea.

#### No cubierto por esta fase

Claves de i18n y clases CSS sin uso en la web (las claves se arman dinámicamente y una búsqueda de texto no las
distingue), rutas de la API que la web no llama (son API pública) y el contenido de `integrations/connectors`,
`integrations/office` e `integrations/site`, que se empaqueta para plataformas externas.

### 2.2 Fase 2, bloque 1: `apps/api/src/infra/` y `apps/api/src/lib/`

Leídos enteros los 18 archivos (2.922 líneas): `infra/` (`db`, `queue`, `evidence`, `kms`, `seal`, `storage`,
`cells`, `webhook-outbox`) y `lib/` (`util`, `redact`, `ip`, `totp`, `password-policy`, `errors`, `csv`, `csp`,
`http-body`, `expected-tenant`). Cada bug corregido tiene su test, visto fallar antes del fix.

#### Corregido

| # | Dónde | Severidad | Qué pasaba | Fix | Test |
|---|---|---|---|---|---|
| F2-1 | `lib/redact.ts:74-79` (`maskEmails`) y `notifications/outbound.ts:74-80` (`scrubPii`) | **alto** | **Bloqueo del proceso sin autenticación.** La expresión de correos `/[A-Za-z0-9._%+-]+@…/g` es cuadrática sobre una corrida larga sin `@`. Corre sobre cada línea de log: la URL de cada pedido (serializador de Fastify) y los errores de los jobs. Medido: una URL de 15 KB (lo que acepta Node) bloquea el proceso 0,4 a 0,6 s por pedido, antes del límite de pedidos; un texto de 64.000 caracteres en un log, 11 s; uno de 1 MB (el error de un proveedor externo), horas. Con un solo hilo, pocos pedidos por segundo dejan la API sin responder | `replaceEmails` en `lib/redact.ts`: parte de cada `@`, busca la parte local hacia atrás y el dominio hacia adelante, en tiempo lineal y con el mismo resultado. `maskEmails` y `scrubPii` la usan (de paso deja de haber dos copias de la expresión) | `test/redact-lineal.test.ts`: techo de tiempo para cinco formas del ataque y resultado idéntico al de la expresión anterior en 23 casos de borde y 5.000 textos al azar |
| F2-2 | `lib/redact.ts:92-93` (`redactSegments`) | bajo | Copiaba todos los segmentos anteriores en cada vuelta: cuadrático en una ruta con miles de `/` (34 ms con 15 KB) | Sólo compara los primeros segmentos (los prefijos de secreto tienen 3 como mucho) | Mismo archivo, caso `/a` repetido |
| F2-3 | `lib/util.ts:49-55` (`verifyPassword`) | bajo | Con un hash guardado con la clave vacía (`scrypt$N$r$p$sal$`), scrypt devolvía 0 bytes y comparar dos vacíos daba `true`: **cualquier contraseña verificaba**. Con partes faltantes o parámetros inválidos, un 500. Sólo alcanzable con una fila de `users` truncada o corrupta: `hashPassword` nunca escribe eso, y `sso-only` / `scim-provisioned` ya daban `false` | Devuelve `false` si falta la sal o la clave, si la clave guardada tiene menos de 16 bytes o si scrypt rechaza los parámetros | `test/util.test.ts`, «un hash guardado truncado o mal formado nunca verifica» |
| F2-4 | `infra/cells.ts:99-110` (`parseCells`) | bajo | `DEFAULT_CELL` no se validaba y va literal al SQL de los barridos (`servedCellsSql`, línea 223). Los ids de `CELLS` sí se validan. Sólo lo controla quien configura el entorno | Misma validación que los ids de `CELLS`; vacío equivale a `us` | `test/data.test.ts`, «DEFAULT_CELL se valida…» |

Cambio de comportamiento observable: ninguno en F2-1 y F2-2 (mismo texto enmascarado). F2-3: un hash corrupto pasa
de «entra con cualquier contraseña» o 500 a credenciales inválidas. F2-4: un `DEFAULT_CELL` con caracteres fuera de
`[a-z0-9-]` ahora aborta el arranque; `DEFAULT_CELL=` vacío pasa de una celda con id vacío a `us`.

#### Encontrado y no corregido

| # | Dónde | Severidad | Qué pasa | Por qué no se tocó |
|---|---|---|---|---|
| F2-5 | `infra/evidence.ts:30-40` | medio | **El hash de la cadena no cubre `actor_label`**, ni `envelope_id` ni `tenant_id`. La línea de tiempo del certificado imprime `actor_label` (`modules/jobs.ts:632`): quien pueda escribir en la base puede cambiar ese texto sin romper la cadena. Lo atenúan los triggers de sólo agregar y que el PDF final va sellado con la línea de tiempo adentro. Está documentado como diseño (`MODELO-DE-DATOS.md`, `connectors/evidence-file.ts:110`) | Requiere decisión (D-9): cambiar la fórmula exige versionar el hash, porque los eventos ya escritos no se pueden recalcular |
| F2-6 | `infra/db.ts:74-79` | bajo | Si el `ROLLBACK` falla, la conexión vuelve al pool sin descartarse y puede quedar con una transacción abortada | Sólo ocurre con node-postgres; los tests corren sobre PGlite y no hay cómo reproducirlo. Recomendado: `client.release(true)` cuando el rollback falla |
| F2-7 | `infra/db.ts:83-96` | bajo | Dentro de `session()`, `tx()` abre la transacción en otra conexión del pool, no en la de la sesión. Hoy sólo lo usan las migraciones sin transacción, que no llaman a `tx()` | Es una trampa para quien lo use después, no un bug activo. Recomendado: que `tx()` de la sesión use su propio cliente |
| F2-8 | `infra/storage.ts:173-180` | bajo | El borrado definitivo en S3 lista las versiones una sola vez e ignora `IsTruncated`: con más de 1.000 versiones bajo el prefijo quedarían sin borrar | Las claves llevan un UUID por archivo y casi no se reescriben. Recomendado: paginar |
| F2-9 | `infra/evidence.ts:40,54` con `lib/util.ts:128-138` | bajo | El hash se calcula con `canonicalJson(data)` y se guarda `JSON.stringify(data)`. Coinciden salvo para un valor con `toJSON` propio que no sea una fecha (un `Buffer`): ese evento quedaría como cadena rota al verificar | No encontré ningún llamador que pase algo así, pero no revisé todos: se mira en el bloque de firma y evidencia |
| F2-10 | `lib/totp.ts:80-87` | informativo | Los códigos de recuperación eligen cada carácter con `byte % 31`: los primeros 8 caracteres del alfabeto salen un 12 % más seguido. Quedan ~49 bits por código | Sin impacto práctico |

#### Para revisar en los bloques que siguen

- La validación de correo `^[^\s@]+@[^\s@]+\.[^\s@]+$` (`agreements/workflows.ts:732` y `:1704`, `identity/scim.ts:659`,
  `identity/sso.ts:425`) también puede ser cuadrática si el texto llega sin tope de largo. Se verifica el tope de cada
  entrada en su bloque.
- `lib/csv.ts` arma el cuerpo de las exportaciones; falta ver en los módulos que lo usan si las celdas que empiezan
  con `=`, `+`, `-` o `@` se neutralizan (inyección de fórmulas en Excel).
- 22 archivos leen `process.env` directo (entre ellos `infra/db.ts`, `infra/cells.ts` e `infra/kms.ts`), con reglas
  propias para vacío e inválido. No es un bug; es candidato de la Fase 3.

#### Sin hallazgos

`infra/queue.ts` (toma con `SKIP LOCKED`, latido, reintentos, apagado y purga), `infra/kms.ts`, `infra/seal.ts`,
`infra/webhook-outbox.ts`, `lib/ip.ts`, `lib/password-policy.ts`, `lib/errors.ts`, `lib/csp.ts`, `lib/http-body.ts`,
`lib/expected-tenant.ts` y el resto de `lib/util.ts` (cifrado AES-256-GCM con etiqueta de 16 bytes fija, HMAC con
separación de propósitos, comparación en tiempo constante).

QA de este bloque (28-Nov-2026): `qa.sh --e2e` verde en 1.009 s con 1.390 tests de la API (8 nuevos); después se sumaron dos casos a los tests y un comentario, verificados con `qa.sh --rapido` y los dos archivos de test. Mutation testing de la API: 95,82 (piso 95) con `test/redact-lineal.test.ts` sumado a `vitest.stryker.config.ts`; sin sumarlo daba 94,81, porque el código nuevo quedaba sin tests enfocados.

### 2.3 Fase 2, bloque 2: acceso, sesiones e identidad

18 archivos, 8.112 líneas. El núcleo (`context`, `access`, `auth`, `sessions`, `login-attempts`, `member-access`,
`owner-check`, `oauth-tokens`, `security-notices`) lo leí entero. `oauth.ts` con `teams.ts`, y `identity/`, los
leyeron enteros dos revisores de sólo lectura; cada hallazgo suyo que se corrigió lo reproduje con un test antes del
fix, y los que no se corrigieron los comprobé leyendo el código que citan, salvo donde se indica.

#### Corregido

| # | Dónde | Severidad | Qué pasaba | Fix | Test |
|---|---|---|---|---|---|
| F2-11 | `identity/sso.ts:425,464` (correo que manda el IdP), `identity/scim.ts:659` (alta SCIM), `agreements/workflows.ts:732,1704` | **alto** | **Bloqueo del proceso con un correo armado.** La validación `^[^\s@]+@[^\s@]+\.[^\s@]+$` es cuadrática (`a@` + miles de puntos + `@`) y recibía valores sin tope de largo: el `email` del token OIDC o del SAML (hasta 1 MB) y `emails[].value` de SCIM (cuerpo de 1 MB). Reproducido: un POST a `/scim/v2/Users` con 60.000 caracteres bloqueó la API 7,4 s; con 1 MB son decenas de minutos (extrapolado). Hace falta ser propietario de una organización con SSO o tener un token SCIM: no es anónimo, pero una sola organización deja sin servicio a todas | `isEmailShaped` en `lib/util.ts`: la misma regla en tiempo lineal, con tope de 320 caracteres. La usan los cinco sitios | `test/account-hardening-bloque2.test.ts` (el POST de 60.000 caracteres) y `test/util.test.ts` (mismo resultado que la expresión en 25 casos de borde y 5.000 textos al azar; 1 MB en menos de 0,5 s) |
| F2-12 | `identity/sso.ts:810` (`GET /v1/auth/sso/start`, `login_hint`) | medio | La misma expresión, **sin autenticación**: el tope es el de las cabeceras de Node (16 KB), unos 0,6 s de proceso bloqueado por pedido, con 30 pedidos por minuto por IP | El mismo `isEmailShaped` | Cubierto por los tests unitarios de `isEmailShaped` (no hay test de la ruta) |
| F2-13 | `teams.ts:1302-1311` (`POST /v1/me/2fa/disable`) y `:1324-1330` (`POST /v1/me/2fa/recovery-codes`) | medio | **El código de la 2FA se podía probar sin cupo por cuenta.** El cupo de 10 códigos en 15 minutos sólo se aplicaba en el segundo paso del ingreso. En estas dos rutas el único freno era el límite por IP: con una cookie de sesión robada y muchas IP se llega al código por fuerza bruta (hasta 3 códigos válidos por ventana sobre 1.000.000) y se apaga la 2FA o se obtienen códigos de recuperación. `ARQUITECTURA.md` ya decía que el cupo era por cuenta | Las dos rutas toman el cupo (`takeTwoFactorAttempt`) antes de verificar y lo vacían con el código correcto (`clearTwoFactorCodeAttempts`) | `test/account-hardening-bloque2.test.ts`: tras 10 códigos incorrectos desde 10 IP, el correcto da 429 y la 2FA sigue activa |
| F2-14 | `identity/scim.ts:275-296` (`applyUserAttrs`) y `:218` (`assertVerifiedDomain`) | medio | **PATCH y PUT de un usuario SCIM cambiaban el correo sin validar el formato**, y el control de dominio verificado miraba `split("@")[1]`. `x@dominio-verificado.com@otro.com` pasaba el control y quedaba como correo de la cuenta. Reproducido. Sólo afecta a usuarios sin otras organizaciones, que no son propietarios ni tienen más permisos que el rol por defecto de SCIM | El cambio de correo exige `isEmailShaped` (una sola `@`) y el dominio se toma después de la última `@` | Mismo archivo: cuatro correos inválidos por PATCH y uno por PUT dan 400 y el correo no cambia; un cambio válido sigue funcionando |
| F2-15 | `identity/scim.ts:846,854` (PATCH de grupo) | bajo | El nombre del grupo se guardaba con `String(valor)` sin validar: `null` quedaba como «null», un objeto como «[object Object]», y vacío como vacío. POST y PUT sí validaban | La misma regla que POST y PUT (texto de 1 a 200 caracteres, sin espacios a los lados) | Mismo archivo |

Cambios de comportamiento observable: un correo de más de 320 caracteres ahora se rechaza en SSO, SCIM y workflows
(F2-11); las rutas de desactivar la 2FA y regenerar códigos responden 429 `too_many_attempts` después de 10 códigos
incorrectos en 15 minutos (F2-13), y esos fallos cuentan en el mismo cupo que el segundo paso del ingreso; SCIM
responde 400 donde antes guardaba un correo o un nombre de grupo inválido (F2-14, F2-15), y el nombre de grupo de un
PATCH se guarda sin espacios a los lados.

Efecto a tener presente de F2-13: quien tenga una cookie de sesión robada puede agotar el cupo de códigos y dejar a la
persona 15 minutos sin poder pasar el segundo paso del ingreso. Es el mismo efecto que ya tenía fallar códigos en el
ingreso, y es preferible a poder adivinar el código.

#### Encontrado y no corregido

| # | Dónde | Severidad | Qué pasa | Por qué no se tocó |
|---|---|---|---|---|
| F2-16 | `oauth.ts:554-665` (canje de código y de refresh) contra las revocaciones: `oauth.ts:128-130`, `:864-881`, `:972-992`, `teams.ts:1234-1243`, `auth.ts:294`, `sessions.ts:138`, `member-access.ts:72` | medio | **Una revocación no alcanza a los tokens que se están emitiendo en ese instante.** Las transacciones son READ COMMITTED: el `UPDATE … SET revoked_at` de «desconectar la app», «cerrar todas las sesiones», restablecer la contraseña o activar la 2FA no ve el par de tokens que un refresh simultáneo insertó y todavía no confirmó. Ese par queda vigente y se sigue renovando cada 30 días; como el consentimiento ya se borró, la app tampoco figura en «Apps conectadas». La ventana son milisegundos, pero una app maliciosa puede refrescar en bucle para acertarla. El PATCH de scopes de una app además no corre en una transacción | No se puede reproducir en la suite: PGlite usa una sola conexión. El análisis es por lectura y por la semántica de Postgres. El fix toca todos los emisores y revocadores (un candado sobre la fila de la app o del consentimiento) y necesita un test contra un Postgres real: decisión D-10 |
| F2-17 | `identity/providers.ts:148-157,259` con `identity/kyc.ts:186,404-415` | medio | **Abandonar la página del proveedor de identidad consume un intento del firmante.** Los estados `expired` y `abandoned` de Veriff y `expired` de Truora se tratan como `declined`. Con 3 intentos, quien abre y cierra la página tres veces queda bloqueado, con `recipient.identity_failed` en la evidencia, sin que el proveedor haya decidido nada. El propio módulo dice lo contrario para su vencimiento interno («no hubo una decisión», `kyc.ts:472-478`) | Cambia qué se escribe en la evidencia y cuándo se bloquea a un firmante: decisión D-11 |
| F2-18 | `identity/kyc.ts:379,575,874` | bajo | Mientras el proveedor responde «en revisión», la consulta que hace la página del firmante cada 5 s renueva `updated_at`, y la verificación no vence nunca por tiempo mientras la pestaña siga abierta. El comentario de `kyc.ts:472-478` y `VERIFICACION-IDENTIDAD.md` dicen que esa consulta no corre el plazo | Va junto con F2-17 (el mismo flujo de estados). Recomendado: no tocar `updated_at` si el estado guardado ya es «en revisión» |
| F2-19 | `teams.ts:531-566` (invitar) | bajo | Si el envío del correo falla, la ruta responde 500 después de haber revocado la invitación anterior y creado la nueva: el link viejo ya no sirve, nadie tiene el nuevo y la auditoría no registra nada | Recomendado: auditar dentro de la transacción y, si el correo falla, responder 201 con el link y un aviso, como ya se hace con las direcciones suprimidas |
| F2-20 | `identity/sso.ts:477,532-534` | bajo | Dos ingresos SSO simultáneos del mismo usuario nuevo: el segundo choca con el índice único del correo y vuelve a la pantalla de ingreso con error. Reintentando entra; no queda estado inconsistente | Recomendado: releer el usuario dentro de la transacción |
| F2-21 | `identity/scim.ts:44-45` (filtro SCIM) | bajo | El filtro, ya con tope de 512 caracteres, cuesta unos 60 ms de proceso por pedido con 512 espacios. Sólo con un token SCIM válido. Medido por el revisor; no lo repetí | Recomendado: bajar el tope o quitar el `\s*` inicial |
| F2-22 | `auth.ts:170` (login) | informativo | El login responde 429 `too_many_attempts` sólo para cuentas que existen: tras 10 intentos se sabe si un correo está registrado. El alta ya lo revela con `email_taken` | No agrega información a lo que ya es público |

#### Sospechas sin confirmar (de los revisores; no las verifiqué)

- Desafío de 2FA abierto al aceptar una invitación (`teams.ts:779`, `:1384`): si el correo de la cuenta cambia por
  SCIM en esos 10 minutos, se uniría una cuenta cuyo correo ya no es el invitado. Falta ver si el cambio de correo por
  SCIM borra los desafíos pendientes de todas las organizaciones.
- `validateAuthorize` (`oauth.ts:243-275`) no compara la organización de la app con la de quien autoriza. Parece a
  propósito (la pantalla muestra de quién es la app); falta confirmarlo como decisión de producto.
- `fetchJson` (`identity/providers.ts:86`) mete hasta 300 caracteres del cuerpo de error de Veriff o Truora en el
  mensaje que va al log. Falta ver si esos cuerpos repiten el nombre o el documento del firmante.
- El JWT del webhook de Truora se acepta sin `exp` (`identity/providers.ts:308`). Sin escenario con impacto.

#### Sin hallazgos

`context.ts` (sesión, API key y token OAuth; cookie `__Host-`), `access.ts` (política por ruta con rechazo por
defecto, control de escalada al crear una API key), `sessions.ts`, `login-attempts.ts` (contadores atómicos),
`member-access.ts`, `owner-check.ts`, `oauth-tokens.ts` (scopes con rechazo por defecto, tope de las familias SSO).
Según los revisores, sin hallazgos en el resto de `oauth.ts` (PKCE obligatorio, `redirect_uri` exacta, secretos sólo
como hash, doble canje serializado), de `teams.ts` (roles, último propietario, invitaciones, grupos), de `sso.ts`
(validación del token OIDC, firma y anti-replay de SAML, destinos salientes), de `kyc.ts` y de `providers.ts` (firmas
de webhooks en tiempo constante sobre el cuerpo crudo).

QA de este bloque (28-Nov-2026): `qa.sh --e2e` verde en 1.182 s con 1.400 tests de la API (10 nuevos). Mutation testing de la API: 95,91 (piso 95), sin mutantes vivos en `isEmailShaped`.

### 2.4 Fase 2, bloque 3: firma y evidencia

28 archivos, 8.399 líneas. Leí enteros `evidence`, `evidence-seal`, `custody`, `verify` y seis auxiliares
(`trust-certificates`, `download-evidence`, `pdf-source`, `fieldvalues`, `stamp-fields`, `anchors`). Dos revisores de
sólo lectura leyeron enteros, por un lado, `envelopes`, `signing`, `signer-token`, `signer-return`,
`signature-handoff`, `participants`, `otp`, `embed`, `envelope-oneshot` y `attachments`; por el otro, `jobs`,
`certsign`, `certsign-requirements`, `reminders`, `retention` y `file-cleanup`. Ninguno encontró nada crítico ni alto
en su parte. Lo corregido se reprodujo antes con un test; lo no corregido lo comprobé leyendo el código citado sólo
donde se indica.

#### Corregido

| # | Dónde | Severidad | Qué pasaba | Fix | Test |
|---|---|---|---|---|---|
| F2-23 | `custody.ts:26-35` (`parseP12`, `POST /v1/certificates`) | **alto** | **Un `.p12` de 1,4 KB bloqueaba la API más de una hora.** El archivo dice cuántas iteraciones usar para derivar sus claves (MAC, bolsa de la clave, bolsa de certificados) y node-forge las ejecuta en JavaScript, sin tope y sin ceder el hilo. Medido: 1.000.000 de iteraciones, 2,3 s; con el contador en 2.000 millones y el mismo tamaño, unos 80 minutos (extrapolado). El costo se paga antes de verificar el MAC: no hace falta un certificado válido ni la contraseña. Alcanza con `settings:manage` en cualquier organización y afecta a todas | Tope de 300.000 iteraciones en las tres derivaciones por las que pasa forge al abrir el archivo; por encima, 400 `invalid_p12` con un mensaje que pide exportarlo de nuevo. OpenSSL y Windows exportan con 2.000 a 10.000; keytool, hasta 100.000 | `test/p12-iteraciones.test.ts`: contador del MAC en 3.000.000 y en 2.000.000.000, y contador de las bolsas en 400.000 con 3DES y con AES-256; los `.p12` normales siguen abriendo |
| F2-24 | `download-evidence.ts:38-48` | bajo | Una descarga explícita del firmante en un sobre **rechazado** agregaba `document.downloaded` a la evidencia, después de `recipient.declined`. La regla escrita (`ARQUITECTURA.md`, «Links de firma») es que la evidencia de un sobre anulado, rechazado o vencido no suma eventos. Un sobre rechazado sigue mostrando sus documentos, a propósito | La descarga no se registra si el sobre está rechazado, anulado o vencido; el estado se relee con el sobre bloqueado | `test/evidence-append-only.test.ts`, «descargas: en un sobre rechazado, anulado o vencido…» |
| F2-25 | `jobs.ts:762` (`finalizeGaveUp`) | bajo | El mensaje de error de una finalización fallida iba crudo a `envelope_events.data.error`, que no se puede editar y que la organización ve en la actividad del sobre. Un error de Postgres trae el valor duplicado («Key (email)=(…)») | El texto pasa por `scrubPii` (correos y teléfonos enmascarados) antes de guardarse. No enmascara nombres de host ni ARN | `test/finalize-invalid-pdf.test.ts`, «último intento con un error cualquiera…» |

Cambio de comportamiento observable: un `.p12` exportado con más de 300.000 iteraciones se rechaza (F2-23); las
descargas en un sobre rechazado dejan de figurar en su actividad (F2-24).

#### Encontrado y no corregido

| # | Dónde | Severidad | Qué pasa | Por qué no se tocó |
|---|---|---|---|---|
| F2-26 | `jobs.ts:137-140,585` contra `envelopes.ts:460` | medio | **Un sobre que no se puede sellar queda en `finalizing` para siempre.** Cuando el documento no es sellable (`InvalidPdfError`) o la cadena está rota, se registra `envelope.finalize_failed` y el correo al remitente dice «Reintentar no lo resuelve: anulá el sobre y envialo de nuevo». Pero `POST /v1/envelopes/:id/void` sólo acepta `sent` o `awaiting_certificates` y responde 409; tampoco se puede borrar, no vence, y la web sólo muestra «Anular» en `sent`. Como no llega a un estado final, la retención nunca purga sus originales, adjuntos ni fotos de identidad. Comprobado leyendo `envelopes.ts:455-460` y el test existente `finalize-invalid-pdf.test.ts` | Permitir anular un sobre que todos firmaron es un cambio de la máquina de estados y de la API, con avisos a los firmantes: decisión D-12 |
| F2-27 | `evidence.ts:149-151` (`DELETE /v1/certificates/:id`) | bajo | Borrar un certificado de la organización le quita el sello de empresa a los sobres ya enviados que lo usaban, sin dejar un evento en la evidencia de esos sobres: se completan sin el sello que se había elegido y la línea de tiempo no dice por qué | Sumar un evento por sobre afectado cambia qué queda en la evidencia; va con D-12 |
| F2-28 | `attachments.ts:117-128` | bajo | Quitar un adjunto no deja evento: la línea de tiempo dice que el firmante subió un archivo con hash X, nada dice que lo quitó, y el PDF final no lo trae | Es un tipo de evento nuevo (con su texto en la línea de tiempo y el certificado); va con D-12 |
| F2-29 | `jobs.ts:743-747`, `certsign.ts:301-304,821-825` | bajo | Si el `COMMIT` falla del lado del cliente después de que Postgres confirmó (conexión cortada), el `catch` borra el archivo recién subido aunque la fila ya lo referencia: un sobre `completed` con el PDF sellado inexistente. `file-cleanup.ts:21-23` documenta que esa misma clase de error ya se corrigió ahí | No se puede reproducir sobre PGlite sin envolver la transacción a mano. Recomendado: borrar sólo si una consulta nueva confirma que la fila no existe |
| F2-30 | `certsign.ts:745,768,826`, `jobs.ts:752`, `attachments.ts:29-36,110` | bajo | Archivos que se borran después del commit con el error tragado y sin anotarse para reintentar: si el borrado falla, queda para siempre una copia del documento (o del adjunto, que puede ser la foto de un documento de identidad) invisible para la retención | Recomendado: anotarlos en `certsign_stale_blobs` y `pending_file_deletions`, que existen para eso |
| F2-31 | `envelopes.ts:173-181`, `envelope-oneshot.ts:346-347` | bajo | `Idempotency-Key`: si algo falla después de confirmar la creación del sobre (la lectura final del detalle), la clave se libera y el reintento crea y envía un segundo sobre, con invitaciones duplicadas | Hace falta inyectar la falla para verlo. Recomendado: guardar el id del sobre en la reserva y liberar la clave sólo si ese sobre no existe |
| F2-32 | `jobs.ts:137-140` | bajo | Si el worker muere justo después de registrar un `InvalidPdfError`, el reintento agrega un segundo `envelope.finalize_failed` y manda un segundo correo | Recomendado: la misma guarda `unlessReportedSince` que ya usa el barrido |
| F2-33 | `retention.ts:213-233` | bajo | La pasada de archivos huérfanos corre en cada barrido (cada 30 s) y recorre `files` y `documents` enteras: `documents.file_id`, `template_documents.file_id`, `agreements.file_id` y `negotiations.file_id` no tienen índice | El fix es una migración con índices: decisión D-13 |

#### Sospechas sin confirmar (de los revisores; no las verifiqué)

- Un firmante con un link válido puede inflar la cadena de eventos del sobre: 20 pases de firma por hora desde el
  celular, cada uno con hasta ~930 KB guardados hasta el barrido, más los eventos de OTP fallido y de descarga. Falta
  ver cómo se comportan la finalización y el certificado con miles de eventos.
- El código de emparejamiento del Firmador (`certsign.ts:369-378`) no se compara con el link vigente: si se corrige el
  contacto o se reemplaza al destinatario con el sobre en `awaiting_certificates`, quien tenía el link anterior
  conservaría un código válido hasta 10 minutos.
- `replaceRecipients` (`envelopes.ts:675,713-722`): el `ON CONFLICT (id) DO UPDATE` no exige que el destinatario sea
  del mismo sobre. Explotarlo requiere adivinar un UUIDv7 ajeno antes de que se inserte.
- Reemplazar a un firmante embebido (`participants.ts:100-125`) no hereda `embedded`: el reemplazo recibe la invitación
  por correo. No está claro si es a propósito.
- `finalizeGaveUp` compara la hora del evento (reloj del proceso) con la del job (reloj de la base): con el worker
  atrasado, el barrido avisaría de más.

#### Sin hallazgos

Míos: `custody.ts` (cifrado de sobre con contexto por organización y certificado, clave de datos borrada de memoria),
`verify.ts` (la verificación pública se ata al hash impreso en el PDF, no a la base), `evidence-seal.ts` (OCSP, CRL y
conectores sólo por el fetch con control de destino), el resto de `evidence.ts`, y los auxiliares. Seguimiento de F2-9:
`NaN`, `undefined` dentro de un array y las fechas dan el mismo texto en el hash y en lo guardado; el desajuste sólo
existiría con un `Buffer`, y ninguno de los revisores encontró un llamador que lo pase.

Según los revisores: máquina de estados del sobre, orden de firma, bloqueo del sobre antes de cada evento, acceso
entre destinatarios, revocación de links, OTP (intento contado antes de comparar), sesión embebida y pase de firma
del celular; idempotencia de los handlers de la cola, doble finalización, purga sólo en estados finales sin tocar
evidencia, y en `certsign` la verificación de la firma contra los atributos y el certificado de esa sesión.

QA de este bloque (28-Nov-2026): `qa.sh --e2e` verde en 1.067 s, con 1.405 tests de la API (5 nuevos).

### 2.5 Fase 2, bloque 4: `packages/pdf`

34 archivos, 8.830 líneas. Leí enteros `finalize.ts` y `docgen.ts` (sin hallazgos). Dos revisores de sólo lectura
leyeron enteros, uno los parsers de entrada hostil (`revisions`, `sanitize`, `inspect`, `stream-budget`, `text-budget`,
`encryption`, `pdfjs-run`, `pdfjs-worker`, `anchors`, `plain-text`, `text`, `images`, `ingest-limit`, `errors`) y el
otro la criptografía (`validate`, `pki`, `cms`, `certcheck`, `sigalg`, `signatures`, `ltv`, `csc`, `provider`,
`incremental`, `placeholder`, `external`, `archive`). Cada hallazgo suyo llegó con un script que lo reproduce; los que
corregí los convertí en tests del paquete y los vi fallar antes del fix. No se revisaron `lab.ts` y `csc-mock.ts` (PKI
y prestador de laboratorio, sólo para pruebas), `i18n.ts`, `layout.ts`, `index.ts`.

Es el bloque con más hallazgos: es el código que recibe archivos de cualquiera.

#### Corregido

| # | Dónde | Severidad | Qué pasaba | Fix | Test |
|---|---|---|---|---|---|
| F2-34 | `inspect.ts:108` (carga con pdf-lib), `revisions.ts:845-858` (`readXrefStream`) | **crítico** | **Un PDF de 713 bytes tumbaba el proceso.** El lector de xref streams de pdf-lib crea una entrada por cada unidad que declara `/Index`, lea o no bytes: con `/W [0 0 0] /Index [0 2000000000]` y el stream vacío, agota la memoria (`FATAL ERROR … heap out of memory`, código 134, no atrapable). Entra por toda ruta que carga un PDF de afuera: subida de documentos, adjuntos del firmante, validador público. Reproducido con 3.000.000 (3 s y ~600 MB) y, por el revisor, con el caso que mata el proceso | Las entradas declaradas tienen que entrar en los bytes del stream (`xrefStreamFits`), en el lector de pdf-lib (parche en `stream-budget.ts`, junto al tope de descompresión que ya existía) y en el lector propio | `test/auditoria-parsers.test.ts`: tres variantes de `/W`, por `preparePdfUpload` y `validatePdf`, con techo de tiempo y de memoria. Después del fix, el script del caso de 2.000.000.000 responde en 64 ms |
| F2-35 | `pki.ts:300` (`statusFromOcsp`) | **alto** | **Un OCSP «good» forjado tapaba una revocación.** La respuesta se elegía sólo por número de serie; pkijs acepta al respondedor si coincide con el emisor que declara el CertID, sin exigir que ese emisor sea el del certificado consultado. El titular de un certificado revocado (o cualquier otro titular de la misma CA) firmaba él mismo un OCSP «good» para su serial, lo metía en el DSS del PDF, y el validador mostraba «no revocado» y «de confianza» aunque el mismo PDF trajera la CRL genuina que lo revoca. La misma función decide si un firmante puede firmar con su certificado | La respuesta tiene que traer el CertID del emisor consultado (hash de su nombre y de su clave) | `test/auditoria-validacion.test.ts`: con la CRL genuina más el OCSP forjado por el revocado o por un tercero, el informe da `revoked`; el OCSP de la CA sigue valiendo |
| F2-36 | `validate.ts:390-398` | **alto** | **Bloqueo del validador público con un PDF sin firmas.** El DSS limitaba la cantidad de elementos (300) pero no su tamaño: cada «certificado» de 30 KB con ~10.000 nodos ASN.1 cuesta ~200 ms de parseo, sincrónico y antes de mirar ninguna firma. 40 elementos: 7,8 s en mi corrida; 300, más de un minuto (extrapolado) | Tope por elemento y total para certificados (8 KB, 256 KB) y OCSP (16 KB, 512 KB), y a lo sumo 40 CRL; lo que no entra se ignora, empezando por lo más viejo | Mismo archivo, caso de 40 elementos con techo de 2 s |
| F2-37 | `sanitize.ts:299` (`regenerateAppearances`) | **alto** | **Un campo de formulario multilínea largo bloqueaba la API.** pdf-lib busca el tamaño de fuente partiendo el texto entero en cada intento: 4.000 caracteres, 5 s; 8.000 (un archivo de 9 KB), 30 s. Pasa al subir un PDF y también al sellar | Por encima de 1.000 caracteres no se regenera la apariencia: se conserva la guardada o, si no hay, la subida se rechaza con `pdf_form_unsupported` | `test/auditoria-parsers.test.ts`, «formulario con un campo de texto multilínea largo» |
| F2-38 | `images.ts:23-27` (`assertPngSize`) | **alto** | **Un PNG animado de 524 bytes ocupaba 1 GB y bloqueaba 5 s** (medido por el revisor). El tope de píxeles miraba sólo el encabezado (1×1), y el decodificador procesa cada cuadro con el tamaño que declara antes de avisar que no admite animaciones. Se llega con un link de firmante: la imagen de la firma o un adjunto | Se rechaza por los chunks de animación, sin decodificar | Mismo archivo, «PNG animado (APNG)» |
| F2-39 | `sanitize.ts:248,424` | **alto** | **Lo que ve el firmante no era lo que se sellaba (SEG-05).** pdf.js resuelve `/Annots` heredado del nodo `/Pages` y lo dibuja; el saneamiento y el copiado del sellado sólo miran las anotaciones de cada página. Un sello que tapa «Precio: 100» con «Precio: 999» se veía al firmar y no quedaba en el PDF sellado; y un link con JavaScript o un adjunto colgados de ahí no pasaban por la limpieza | Se borran `/Annots` y `/AA` de los nodos intermedios del árbol de páginas antes de limpiar | Mismo archivo, «anotaciones heredadas de /Pages» |
| F2-40 | `incremental.ts:185-188,202`, `finalize.ts:485-491` | medio | **Los textos del diccionario de firma iban sin escapar.** El nombre del firmante (el CN de su certificado), el de la organización, el nombre del producto y la URL de soporte de la marca se escribían como string literal de PDF sin escapar paréntesis ni barras. Un paréntesis sin cerrar dejaba la firma o el sello ilegibles sin ningún error; uno puesto a propósito agregaba claves al diccionario (un motivo y una fecha falsos, que el validador leía) | En las firmas incrementales, strings en hexadecimal; en el sello de plataforma (lo arma `@signpdf`), se escapan antes | `test/auditoria-validacion.test.ts`, dos grupos de «diccionario de firma» |
| F2-41 | `validate.ts:453-456` | medio | **Un sello de tiempo de documento firmado por cualquiera salía «De confianza».** La cadena de un DocTimeStamp se evaluaba a la fecha que declara el propio token y sin exigir que lo firme una TSA (EKU `timeStamping`): servía el certificado de cualquier persona de una CA de confianza, incluso vencido, eligiendo la fecha | La cadena de un sello de documento sólo cuenta como de confianza si el sello lo es | Mismo archivo, «sello de documento» |
| F2-42 | `pki.ts:180,203` (`fetchOcsp`, `fetchCrl`) | medio | **Sin tope de URLs de OCSP y CRL por certificado.** Un certificado con 300 de cada una generaba 600 pedidos en serie con 10 s de espera cada uno (hasta 100 minutos), al llevar un sello a B-LT con la cadena del certificado de un firmante o en el validador con revocación en línea | A lo sumo 3 URLs de cada tipo por certificado | Mismo archivo, «tope de URLs» |
| F2-43 | `sanitize.ts:218,224,860` | bajo | `push(...arreglo)` con un arreglo de más de ~125.000 elementos tira `RangeError`, que no es un error tipado: un PDF con un `/Annots` o cualquier arreglo de ese tamaño daba 500 | Bucle en vez de spread | `test/auditoria-parsers.test.ts`, «arreglos enormes» |

Cambios de comportamiento observable: se rechazan los PNG animados, los `.pdf` cuyo xref stream declara más de lo que
trae, y los formularios con un campo multilínea de más de 1.000 caracteres sin apariencia guardada; las anotaciones
heredadas de `/Pages` desaparecen del documento guardado; el validador ignora elementos del DSS por encima de los
topes, deja de dar por buena una respuesta OCSP que no es del emisor y deja de marcar «de confianza» un sello de
documento que no es de una TSA; el nombre y el motivo de las firmas nuevas se escriben en hexadecimal.

#### Encontrado y no corregido

| # | Dónde | Severidad | Qué pasa | Por qué no se tocó |
|---|---|---|---|---|
| F2-44 | `revisions.ts:1063-1064`, `:1011`, `:962-967`, `:1072-1074` | **alto** | **Tres formas de modificar un PDF después de una firma que el detector da por inocuas** (`evidence_only`), todas reproducidas por el revisor con pdf.js mostrando «ORIGINAL» en la revisión firmada y «ALTERADO» en el documento completo: (a) reemplazar un objeto por uno con `/Type /ObjStm` o `/XRef`, que el detector saltea; (b) un archivo híbrido cuyo `/XRefStm` tiene su propio `/Prev`, que no se sigue; (c) cuatro variantes de xref que el lector propio no puede leer y pdf.js sí (espacios o un comentario antes del objeto, `/Prev` a sí mismo, entradas sin relleno): «no pude leer» se toma como «sin diferencias», y `inspectPdf` además deja de marcar el archivo como ambiguo. No afecta a los documentos que se suben para firmar, que se reescriben enteros; sí a la validación de PDFs ya firmados y a `inspectPdf` (repositorio de acuerdos, MCP) | Es el corazón del detector de ataques a PDFs firmados (1.161 líneas, con su propia batería de tests). Corregirlo bien es recorrer el xref con las mismas reglas que pdf.js y fallar cerrado ante lo que no se puede leer; hacerlo a las apuradas arriesga falsos positivos en PDFs legítimos. Decisión D-14 |
| F2-45 | `pki.ts:219,425` | medio | **Las CRL reales de más de ~50 KB no se pueden leer.** asn1js corta en 10.000 nodos y una CRL usa ~7 por entrada: con 1.500 certificados revocados ya falla. Para una CA sin OCSP, un certificado revocado queda «sin comprobar»; el validador lo avisa, pero la firma con certificado deja firmar con el aviso «la autoridad certificante no respondió», que no es lo que pasó. El tope de 5 MB es inalcanzable | Hace falta un lector de CRL propio y acotado, o parsear fuera del hilo: decisión D-14 |
| F2-46 | `ltv.ts:91-102` | medio | Al llevar un sello a B-LT, cualquier respuesta OCSP «successful» se incrusta sin verificar firma, serial ni estado, y el certificado se da por cubierto: no se prueba la CRL ni se informa el faltante | Recomendado: aceptar el OCSP sólo si `statusFromOcsp` devuelve un estado para ese certificado |
| F2-47 | `sanitize.ts:428-434` | medio | Una anotación que no es un campo, marcada «no ver en pantalla» e «imprimir» (`/F 36`), sobrevive al saneamiento: el firmante no la ve y el PDF sellado impreso sí la muestra | Recomendado: quitar las anotaciones ocultas o sin vista, como ya se hace con los campos. Va con D-14 (es SEG-05) |
| F2-48 | `stream-budget.ts:78-88`, `text-budget.ts:57-63` | medio | Un stream comprimido que termina en un bloque dañado no descuenta del tope de descompresión: 20 streams en 2,45 MB ocupan 6,9 s (medido por el revisor); con el máximo de subida serían más de un minuto por archivo (extrapolado) | Recomendado: descontar lo producido aunque la descompresión termine en error |
| F2-49 | `sanitize.ts:754-784` (`closeMarkedContent`) | medio | El tope de 32 MB es por formulario y no por documento: un PDF de 3 KB con 6 formularios ocupa 8,9 s del worker de sellado (medido por el revisor) | Recomendado: un presupuesto total por documento |
| F2-50 | `validate.ts:125-142,155`, `:516-519` | bajo | El validador no marca como débil una firma RSA-PSS con SHA-1 (el hash va en los parámetros) ni mira el uso de clave del firmante: una firma hecha con el certificado de una TSA sale de confianza sin avisos | Recomendado |
| F2-51 | `sanitize.ts` (`stripActiveContent`) | bajo | Residuos que pdf.js no ejecuta: `/Names /AlternatePresentations` y `/Renditions`, enlaces `javascript:` y `file:`, `/PA` con Launch, `/URI /Base` | Recomendado: dejar en `/Names` sólo `/Dests` y restringir los enlaces a http, https y mailto |

#### Sospechas sin confirmar (de los revisores; no las verifiqué)

- El nonce del pedido a la TSA (`cms.ts:179-187`) sale con un entero no mínimo 1 de cada 256 veces; si alguna TSA lo
  rechaza, sería una caída esporádica a un sello sin fecha.
- La construcción de cadenas (`pki.ts:148-175`) no aplica `pathLenConstraint` ni `nameConstraints`; sólo importa con
  una CA subordinada que emite mal.
- El espacio reservado para la firma (24 o 32 KB) se controla después de firmar: con una cadena larga más un token
  grande, cada reintento gastaría otra firma del prestador.
- `statusFromCrl` no mira CRL particionadas ni delta.
- `revisions.ts:34-55`: recursión sin tope en `Canon.of`.
- `images.ts:35-38`: la cola de decodificaciones no tiene tope ni tiempo de espera.
- `docgen.ts:297,302`: una tabla con más de ~120.000 filas haría fallar un `Math.max(...filas)` con un 500; no
  verifiqué si el motor de plantillas corta antes.

#### Sin hallazgos

`finalize.ts` y `docgen.ts` (míos). Según los revisores: en `validate.ts`, la cobertura del ByteRange, el contenido
firmado, la atadura del certificado y las anclas de confianza (el DSS no aporta anclas); `cms.ts` (atributos firmados,
verificación de la firma del proveedor y del token de la TSA antes de incrustarlo); `certcheck.ts`; `sigalg.ts`;
`signatures.ts`; `csc.ts` (la firma devuelta se verifica contra el certificado y el hash pedidos; PIN y SAD fuera de
los errores); `external.ts`; `placeholder.ts`; `encryption.ts`; `pdfjs-run.ts` (proceso hijo con tope de tiempo y
SIGKILL); `ingest-limit.ts`; y de `sanitize.ts`, la quita de JavaScript, acciones, adjuntos y capas en las formas
comunes y en las indirectas o con escapes.

QA de este bloque (28-Nov-2026): `qa.sh --e2e` verde en 1.113 s; la suite de `packages/pdf` pasa de 202 a 218 tests. Mutation testing de pdf: 38,93 (piso 38; sólo muta `signatures.ts`, que no cambió).

### 2.6 Fase 2, bloque 5: cobro y webhooks

14 archivos, 5.208 líneas. Leí entero `billing/webhooks.ts` (firma de los avisos de Stripe y Mercado Pago, toma de
eventos, altas y bajas de suscripción): sin hallazgos. Dos revisores de sólo lectura leyeron enteros, uno el resto de
`billing/` (`payments`, `providers`, `plans`, `subscriptions`, `payment-close`, `mock-page`, `index`) y el otro los
webhooks salientes (`modules/webhooks.ts`, `platform-fanout.ts`, `devapi/events.ts`, `notify-integrations.ts`,
`infra/queue.ts`, `infra/webhook-outbox.ts`).

Es el bloque con menos hallazgos: ninguno crítico ni alto. El guard anti-SSRF resistió las 27 entradas hostiles que
probó el revisor (decimal, octal, hexadecimal, `::ffff:`, NAT64, 6to4, Teredo, link-local, metadata de nube) y valida
la dirección en la misma resolución con la que conecta.

#### Corregido

| # | Dónde | Severidad | Qué pasaba | Fix | Test |
|---|---|---|---|---|---|
| F2-55 | `experience.ts:213-215`, migración `0013` (`ON DELETE CASCADE`) | medio | **Una corrección que quitaba al pagador borraba el cobro ya pagado.** La guarda sólo frenaba los cobros pendientes; con el cobro pagado, el borrado del destinatario se llevaba la fila en cascada. Se llega porque se puede pagar sin abrir el sobre. Quedaba dinero cobrado sin constancia, y un reembolso o una disputa posteriores no encontraban el pago | La guarda rechaza con cualquier cobro del destinatario (`recipient_is_payer`, con el mensaje que corresponde) | `test/payments-envelope-hardening.test.ts`, visto fallar: la corrección daba 200 y el cobro desaparecía |
| F2-56 | `billing/providers.ts:104,158,249,324` | bajo | Un 200 del proveedor que no es JSON (un proxy, una página de mantenimiento) se tomaba como un checkout creado sin id ni URL: el cobro quedaba «con checkout creado» y el firmante recibía una respuesta sin a dónde ir a pagar | Las cuatro altas exigen id y URL; si faltan, error del proveedor (502) | Mismo archivo. Lo reprodujo el revisor con su script antes del fix; el test lo escribí junto con el fix |
| F2-52 | `webhooks.ts:211` (`postToCustomerUrl`) | bajo | Un byte NUL en la respuesta del receptor hacía fallar el guardado de la respuesta (Postgres no lo acepta) después de que el webhook había salido bien: la entrega se repetía hasta 8 veces y quedaba como fallida. Lo mismo en los avisos a canales. Sólo daña a la propia organización | Se quitan los NUL de la respuesta antes de devolverla | `test/webhooks-health.test.ts`, visto fallar |
| F2-54 | `webhooks.ts:518-520` | bajo | El chequeo de permisos de las integraciones se marcaba hecho antes de hacerlo: si la consulta fallaba, durante 60 s ese proceso seguía entregando a una integración que había perdido permisos | Si el chequeo no termina, no cuenta como hecho | Mismo archivo, visto fallar |
| F2-53 | `notify-integrations.ts:209-213,225`, `webhooks.ts:989` | bajo | Tres consultas con `WHERE id = $1` sin `tenant_id`. No era explotable (el id sale de una fila ya filtrada por organización), pero rompe la regla del repo | Se agrega el filtro | Sin test propio: no hay comportamiento que cambie |
| F2-59 | `payments.ts:707,763`, `subscriptions.ts:255,283,298,349` | bajo | El mensaje crudo del proveedor de pagos llegaba al cliente, también al firmante sin sesión: podía traer detalle de la cuenta de la plataforma o el nombre de una variable de entorno («Stripe no está configurado (STRIPE_SECRET_KEY)») | Mensaje fijo con el mismo código (`payment_provider_error`, `billing_provider_error`, que la web ya traduce a PT-BR y EN) y el detalle al log | `test/payments-envelope-hardening.test.ts`, visto fallar |
| F2-60 | `payments.ts:299-332,691-698` | bajo | Una sesión de Stripe que la cuenta ya no conoce (404, p. ej. después de cambiar las claves) no se soltaba nunca: el barrido la reintentaba en cada pasada y el firmante recibía 502 al querer pagar, con el sobre trabado. El 404 sólo estaba tratado para Mercado Pago | El 404 cuenta como sesión cerrada: el barrido la suelta y al firmante se le crea una nueva | Mismo archivo, visto fallar (el caso del firmante; el del barrido no tiene test propio) |
| F2-58 | `webhooks.ts:779`, `notify-integrations.ts:156,248` | bajo | En las entregas de webhooks y en la prueba de un aviso a canales, el error «resuelve a una dirección interna» se distinguía del de un nombre inexistente: quien administra webhooks podía enumerar nombres del DNS interno | Los dos casos dan el mismo texto al cliente (`destinationErrorText`) | `test/webhooks-health.test.ts`, visto fallar. Queda sin tocar lo que se anota abajo |

Cambios de comportamiento observable: no se puede quitar en una corrección al destinatario que ya pagó el cobro del
sobre (409); un 200 sin id ni URL del proveedor de pagos da 502 en vez de una respuesta vacía; los errores
del proveedor de pagos y los de destino de un webhook cambian de texto (los códigos no cambian); una sesión de Stripe
desconocida ya no da 502 al firmante.

#### Encontrado y no corregido

| # | Dónde | Severidad | Qué pasa | Por qué no se tocó |
|---|---|---|---|---|
| F2-57 | `infra/queue.ts:225-238`, `worker.ts:30`, `webhooks.ts:38-41` | medio | **Una organización con webhooks lentos ocupa todos los workers.** La cola no tiene cupo por organización ni por endpoint: 20 endpoints que aceptan la conexión y no responden son 20 entregas de 10 s por evento, con 8 intentos. Un envío masivo de 500 sobres encola 10.000 entregas, unas 7 horas de los 4 workers por delante de los trabajos de igual prioridad de las demás organizaciones (webhooks, exportaciones, CRM, acuerdos). Correos y finalización tienen más prioridad y sólo esperan a que se libere un worker (hasta ~10 s). La desactivación automática pide 50 fallas y 72 h. Demostrado leyendo el camino; no se midió con un receptor | El fix es un cupo por organización en la toma de trabajos (columna nueva en `jobs`) o un pool aparte para webhooks: esquema y operación. Decisión D-15 |
| F2-61 | `webhooks.ts:160,177` y quienes lo usan (`crm/index.ts:766`, `agreements/workflows.ts:864`, descarga de documentos por URL) | bajo | Lo que quedó de F2-58. El mismo mensaje «resuelve a una dirección interna» sigue llegando al cliente en el CRM, los pasos HTTP de workflows y la descarga de documentos por URL, donde además está documentado como ejemplo en el OpenAPI. Y los webhooks salen a cualquier puerto: los errores de conexión delatan qué puertos tiene abiertos un host público de terceros | Cambiar un mensaje documentado de la API pública y limitar puertos (443, quizá 8443) puede romper integraciones de clientes: va con D-15 |

#### Sospechas sin confirmar (de los revisores; no las verifiqué)

- `plans.ts:65-68`: el plan vigente es sólo `tenants.billing_plan`; nada concilia contra el proveedor. Si se pierde el
  aviso de baja o de impago, el plan pago queda indefinidamente.
- `providers.ts:308-325`, `billing/webhooks.ts:459`: el plan de Mercado Pago se otorga con la suscripción autorizada,
  no con el primer cobro acreditado. Si ese cobro se rechaza, habría plan pago hasta que Mercado Pago la pause. Hay que
  confirmarlo contra el comportamiento real de Mercado Pago.
- `shared/billing.ts:143`: el tope del monto de un cobro supera el de Stripe en varias monedas; el error aparecería
  recién cuando el firmante intenta pagar.
- `devapi/events.ts:236`: `/v1/events` con `scope=all` devuelve el `data` completo de la evidencia a cualquier miembro
  que vea el sobre. Si trae IP o teléfono del firmante, convendría pedir `audit:view`.
- `devapi/events.ts:312`: el stream mira la revocación de la API key, no un vencimiento (si existe esa columna).
- `devapi/events.ts:97-106,345`: cada stream abierto hace una consulta por segundo durante hasta una hora; el tope de
  5 streams es por proceso. Costo sin medir.
- `billing/webhooks.ts:385-389` (mía): una suscripción de Stripe en estado `paused` conserva el plan pago. Sólo
  importa si se usan períodos de prueba.

#### Observaciones de producto (no son bugs)

Los revisores las anotaron como decisiones ya tomadas o pendientes del producto; van acá para que no se pierdan:

- Un cobro pagado en un sobre que después se anula, se rechaza o vence no se reembolsa solo (queda constancia).
- Un reembolso total o un contracargo posterior no reabre ni bloquea el sobre.
- Un cambio de plan es un checkout nuevo a precio completo, sin prorrateo; la baja de Mercado Pago pasa a Free de
  inmediato, sin conservar el período pago.
- Bajar a Free no exige reducir usuarios ni apagar SSO o SCIM.
- Un cobro «después de firmar» no vence: si el pagador no paga, el sobre queda enviado indefinidamente.
- El payload de los webhooks lleva nombre y correo de todos los destinatarios y se guarda 90 días.
- Los avisos a canales (Slack, Teams) no se desactivan solos: un destino que da 404 sigue recibiendo un pedido por
  evento.

#### Sin hallazgos

- `billing/webhooks.ts`: firma verificada antes de tocar nada, cuerpo de Stripe sin reparsear, el id de Mercado Pago
  que se procesa es el firmado, cada evento se procesa una vez, ids hacia el proveedor con `encodeURIComponent`.
- Cobro: toda ruta filtra por organización y pide `billing:manage`; los importes salen del servidor; los pagos se
  marcan con el sobre bloqueado; el proveedor simulado no se alcanza en producción sin `PAYMENTS_MOCK_ENABLED`; las
  URLs de retorno se arman en el servidor.
- Webhooks salientes: HMAC con timestamp por intento, secreto cifrado y mostrado una sola vez, cabeceras fijas (sin
  CRLF), respuesta acotada a 2.000 caracteres y 10 s, duplicados cubiertos por `UNIQUE (endpoint_id, event_id)`.
- De paso: las exportaciones CSV (`audit.ts`, `agreements/common.ts`) ya neutralizan la inyección de fórmulas, que
  había quedado anotada para revisar. Hay dos `csvCell` casi iguales: va a la Fase 3.

### 2.7 Fase 2, bloque 6: acuerdos, MCP, CRM, conectores, IA y formularios web

Unas 16.700 líneas. Leí enteros `app.ts`, `webforms.ts` y `public-intake.ts` (sin hallazgos de fondo). Dos revisores de
sólo lectura leyeron enteros, uno `agreements/` y `mcp/` (más el motor de plantillas de `packages/shared` al que
llegan) y el otro `crm/`, `connectors/` y `ai/`. Queda para el bloque siguiente el resto de la API (`data/`,
`white-label/`, `devapi/` salvo eventos, `notifications/`, `storage-export`, `bulk`, `templates`, `experience`,
`custom-domains`, `embed` y los módulos chicos).

La clase de bug que más se repite sigue siendo la misma de los bloques anteriores: un regex cuadrático sobre un texto
que elige otro y que no tiene tope de largo.

#### Corregido

| # | Dónde | Severidad | Qué pasaba | Fix | Test |
|---|---|---|---|---|---|
| F2-66 | `packages/shared/src/agreements-engine.ts:696` (`parseLocaleNumber`) | **alto** | **Un «número» de 80.000 caracteres bloqueaba la API 8 s; con 1 MB, unos 24 minutos (extrapolado).** El regex final es cuadrático y no había tope de largo. Con sesión, cualquiera que pueda crear sobres lo dispara con `POST /v1/document-templates/render` y un dato largo. **Sin sesión**, por el paso de formulario de un workflow de inicio público: los campos número aceptan 5.000 caracteres y hasta 40 campos, 2,6 s de CPU por pedido según la medición del revisor, y un valor inválido no consume el token | Tope de 200 caracteres antes de mirar nada y un regex lineal equivalente | `test/auditoria-bloque6.test.ts`, visto fallar (7,5 s) |
| F2-62 | `ai/heuristics.ts:65-81` | medio | **Detección de campos: un rótulo larguísimo bloqueaba el hilo.** El tope de 140 caracteres se aplicaba a la línea y no al rótulo de la línea de abajo, sobre el que corre un recorte cuadrático: 50.000 «:» eran 4 s; 200.000, 73 s. Lo dispara cualquier miembro con un PDF propio y `POST /v1/envelopes/:id/ai/detect-fields`; las heurísticas corren con la IA apagada también. Medido sobre la función, no de punta a punta con un PDF | El rótulo se acota a 200 caracteres | Mismo archivo, visto fallar (4,4 s) |
| F2-63 | `connectors/providers.ts:392,399,245` | medio | **El regex de correo cuadrático seguía en los conectores de CLM** (quedó fuera de F2-11): un atributo terminado en `email` con un valor hostil de 40 KB eran 3,4 s, en la API o en el worker (donde además se reintenta). El dato viene de la cuenta del tercero | `isEmailShaped`, como en el resto | Mismo archivo, visto fallar (3,8 s) |
| F2-64 | `crm/providers.ts:876-885` (`findByIdentification`) | medio | **Un número de documento sin letras ni números vinculaba el contrato a un cliente cualquiera del ERP.** «...» o «—» quedaban vacíos al limpiar, se consultaba a Siigo o Alegra con el filtro vacío y se tomaba el primer resultado: el PDF firmado o la nota con el link quedaban en el registro de otro cliente de la misma organización. Demostrado con el proveedor simulado; que el ERP real devuelva la lista completa con el filtro vacío es un supuesto | Sin letras ni números no se consulta | Mismo archivo, visto fallar |
| F2-65 | `ai/heuristics.ts:443` (`mockMetadata`) | bajo | El regex de montos del proveedor de IA simulado era cuadrático sobre una corrida de dígitos (50.000: 8 s). En producción el simulado no se usa; afecta a dev sin clave | Línea acotada a 2.000 caracteres y cuantificadores con tope | Mismo archivo, visto fallar (4,5 s) |
| F2-67 | `mcp/index.ts:736-751` | bajo | Si fallaba la auditoría del link de descarga que crea un agente, el link quedaba creado sin registro y sin una línea en el log | El error se registra en el log | Sin test: sólo cambia el log |
| F2-68 | `webforms.ts:462-465` | bajo | Un `UPDATE` de formularios web con `WHERE id = $1` sin `tenant_id` (no explotable: el id sale de una fila ya filtrada) | Se agrega el filtro | Sin test: no cambia comportamiento |

Cambios de comportamiento observable: un texto de más de 200 caracteres ya no se lee como número en las plantillas
(se imprime tal cual); una identificación sin letras ni números no vincula nada en el ERP.

#### Encontrado y no corregido

| # | Dónde | Severidad | Qué pasa | Por qué no se tocó |
|---|---|---|---|---|
| F2-69 | `agreements/retention.ts:103-106`, `negotiations.ts:574` | bajo (cumplimiento) | **La purga de una negociación deja texto negociado.** Limpia los datos, los mensajes y las propuestas, pero no `clause_overrides` (el texto de cláusulas aceptado de la contraparte) ni las copias de plantilla y cláusulas; y `GET /v1/negotiations/:id` no corta por `data_purged_at`: vuelve a renderizar y devuelve el texto. El PDF subido a la negociación no se borra nunca (excluido a propósito). En workflows, la purga deja `workflow_runs.steps`, con las cabeceras de los pasos HTTP | Qué se borra al purgar es una decisión de retención de datos (y borrar de más no tiene vuelta): decisión D-16 |
| F2-70 | `negotiations.ts:994-996` | bajo | Una cláusula propuesta por la contraparte puede traer variables (`{{interno.margen}}`) o marcas de firma: si el remitente la acepta, el documento muestra datos que la plantilla no mostraba o suma un rol de firma. El remitente ve el `{{…}}` literal antes de aceptar | Recomendado: rechazar las propuestas con variables no negociables o marcas nuevas. Toca las reglas de la negociación: va con D-16 |
| F2-71 | `mcp/index.ts:1025-1030` | bajo | `/mcp` lee y parsea hasta 14,7 MB de cuerpo antes de autenticar (el tope general es 2 MB): 135 ms y 78 MB por pedido sin credencial, según la medición del revisor sobre una app mínima con la misma forma; 300 pedidos por minuto por IP | Recomendado: responder 401 en `onRequest` si no hay una credencial válida. No lo hice en esta pasada porque cambia el orden de la autenticación del servidor MCP y merece su prueba con un cliente real |

#### Sospechas sin confirmar (de los revisores; no las verifiqué)

- `crm/providers.ts:297,366,501`, `connectors/providers.ts:99,343`: los pedidos a los terceros siguen redirecciones.
  El canje de OAuth de Kommo manda el secreto del cliente a cualquier subdominio de `kommo.com` o `amocrm.com` que
  llegue en `?referer=`; una redirección 307 en uno de esos hosts lo reenviaría a otro origen. Recomendado:
  `redirect: "error"` en los pedidos de token y de API.
- `crm/index.ts:1313`, `connectors/index.ts:1135`: un reintento manual mientras el trabajo corre puede subir el PDF dos
  veces al CRM.
- `ai/sweep.ts:150-152`, `ai/routes.ts:493-512`: consumo de IA que puede quedar sin contar si falla el registro, y el
  cupo del firmante para el resumen servido desde caché se mira fuera de la transacción.
- `crm/index.ts:158`, `connectors/index.ts:170`: un error no clasificado llega al cliente con su mensaje interno, y el
  mensaje del tercero no se recorta (con TOTVS, hasta 5 MB en la respuesta y en el log).
- `negotiations.ts:314`: una variable dentro de un `{{#if}}` falso llega con su valor a la contraparte aunque el
  documento no la muestre.
- `workflows.ts`: dos pasos de generación con la misma clave de salida dejarían un archivo huérfano.
- `repository.ts:521-526`: el borrado de un acuerdo, la limpieza del archivo y la auditoría no van en una transacción.
- `crm/index.ts:317,552,559,571`: consultas de los trabajos en segundo plano por id sin `tenant_id` (internas).

#### Observaciones de producto (no son bugs)

- Los links públicos de contraparte de una negociación y de un workflow no vencen ni se pueden revocar.
- La confirmación de las acciones del MCP (`confirmToken`) la emite y la consume el mismo agente: frena envíos
  accidentales, no es una aprobación humana.
- El `state` de OAuth de CRM y conectores se puede reusar durante 10 minutos.
- El webhook entrante de conectores no exige firma: el secreto va en la URL.
- El vínculo con el ERP es por el número de documento declarado: quien declare el de otro cliente lleva el contrato a
  ese registro.

#### Sin hallazgos

- `app.ts`: cabeceras (CSP sin `unsafe-inline`, `frame-ancestors 'none'`), control de origen para la cookie, límites
  de pedidos, manejo de errores sin detalle interno. Las siete rutas `/dev/*` que crean o ejecutan algo sólo existen en
  el entorno local; `/dev/mailbox` pide sesión fuera de local.
- `webforms.ts`, `public-intake.ts`: token del formulario de un solo uso, topes por formulario y por organización bajo
  bloqueo, correo sin verificar que no recibe avisos.
- Acuerdos y MCP: todas las consultas filtran por organización; tokens públicos de 256 bits guardados como hash; los
  pasos HTTP de workflows pasan por el guard anti-SSRF y descartan `Host`; sin `eval`; las herramientas del MCP corren
  con la credencial y los permisos del agente; SQL parametrizado e `ILIKE` escapado.
- CRM, conectores e IA: sin IDOR; `state` de OAuth cifrado y atado a usuario y organización; tokens de terceros
  cifrados y fuera de los listados; firma del webhook de HubSpot en tiempo constante; respuestas de terceros acotadas;
  la IA es opcional por organización, su salida se valida y las sugerencias no se aplican solas.

### 2.8 Fase 2, bloque 7: resto de la API

Unas 14.000 líneas, lo último de `apps/api`. Leí entero `embed.ts` (firma embebida; sin hallazgos). Dos revisores de
sólo lectura leyeron enteros, uno `data/`, `white-label/`, `custom-domains.ts`, `storage-export.ts`, `branding.ts`,
`organization-settings.ts`, `integrations-static.ts` y `spa.ts`; el otro `notifications/`, `bulk.ts`, `templates.ts`,
`experience.ts`, `envelope-oneshot.ts`, `lowcode.ts`, `audit.ts`, `reminders.ts`, `logic.ts`, `mappers.ts`,
`fieldvalues.ts`, `stamp-fields.ts`, `pdf-source.ts`, `channel-policy.ts`, `admin-alerts.ts`, `security-notices.ts` y
el resto de `devapi/`. No se leyeron los `openapi*.ts` (documentación generada a mano, sin lógica) más que por arriba.

#### Corregido

| # | Dónde | Severidad | Qué pasaba | Fix | Test |
|---|---|---|---|---|---|
| F2-72 | `bulk.ts:219,257-262` (`csvToRows`) | **alto** | **Un CSV de envío masivo con un millón de columnas bloqueaba la API.** Se acotaban las filas (5.000) y no las columnas, y cada fila se recorre contra todas: 1 MB (un millón de comas y 100 filas) eran 2,7 s; con el archivo máximo de 10 MB, unos 15 minutos (extrapolado por el revisor). Lo dispara cualquier miembro que pueda crear sobres en un plan con envío masivo, también desde la validación previa | Más de 500 columnas: error de archivo, sin recorrer las filas | `test/auditoria-bloque7.test.ts`, visto fallar (5,4 s) |
| F2-73 | `logic.ts:35-50` (`validateLogic`) | **alto** | **500 campos número con la misma etiqueta y fórmulas largas eran 8,6 s**, dentro de la transacción y con el sobre o la plantilla bloqueados. Por cada etiqueta repetida se volvían a leer todas las fórmulas. Cualquier miembro que pueda crear sobres, en cualquier plan (cuerpo de 362 KB) | Las etiquetas citadas por las fórmulas se calculan una sola vez | Mismo archivo, visto fallar (6,1 s); otro test fija que la regla sigue rechazando lo que rechazaba |
| F2-75 | `custom-domains.ts:443-447`, `white-label/routes.ts:686-692`, `data/sso-domains.ts:143-147` | medio | **Un «verificar» manual que fallaba mantenía verificado para siempre un dominio perdido.** El intento fallido dejaba el dominio verificado y anotaba «controlado recién»; la re-verificación periódica sólo mira los controlados hace más de 6 h. Una organización que ya no controla el dominio (o a la que el dueño le quitó los registros para revocarla) lo conservaba apretando «verificar» cada tanto: seguía recibiendo certificados y links de firma en ese host, su proveedor de identidad seguía siendo el destino de «Continuar con SSO» para esos correos, y el dueño real recibía «ya lo verificó otra organización» | Un intento fallido sobre un dominio ya verificado no toca la fecha del último control (ni, en SSO, la marca de la primera falta) | `test/auditoria-dominios.test.ts`, visto fallar para dominio propio y SSO. El de sub-marca tiene el mismo fix y no tiene test propio |
| F2-74 | `templates.ts:747-767` (`planFromTemplate`) | medio | El prellenado no tiene tope de claves y cada una recorría todos los campos dos veces: 50.000 claves (1,2 MB) contra una plantilla de 500 campos eran 3,2 s | Campos indexados por id y por etiqueta | `test/auditoria-bloque7.test.ts`, visto fallar (2,2 s), con las reglas de siempre verificadas |
| F2-76 | `white-label/routes.ts:731` | medio | El alta de un dominio de correo generaba la clave DKIM (RSA de 2.048 bits) de forma sincrónica: unos 80 ms de hilo ocupado por pedido (hasta 330), para todas las organizaciones. Con el límite general de 600 pedidos por minuto, un administrador con marca blanca ocupaba casi todo el hilo | Generación asíncrona. El tope de dominios por organización queda en D-17 | Sin test propio: los de `white-label.test.ts` siguen pasando |
| F2-77 | `storage-export.ts:1247,1468,1707` | bajo | Lo que había quedado de F2-58 para la exportación a S3: el alta, la prueba y el error guardado de una conexión distinguían «resuelve a una dirección interna» de un nombre inexistente | `destinationErrorText`, como en webhooks | Cubierto por el test de F2-58 |

Cambios de comportamiento observable: un CSV de envío masivo con más de 500 columnas se rechaza; verificar a mano un
dominio ya verificado, si falla, ya no actualiza la fecha del último control.

#### Encontrado y no corregido

| # | Dónde | Severidad | Qué pasa | Por qué no se tocó |
|---|---|---|---|---|
| F2-78 | `experience.ts:928-954,373-375` | medio | **Reenviar la copia final y corregir canales no tienen espera ni tope.** Cada llamada a `resend-copy` encola un aviso (correo, WhatsApp con costo, Telegram), y alternar los canales de un destinatario en una corrección reencola la invitación: el dueño de un sobre puede bombardear a un tercero con la marca de la plataforma, gastar WhatsApp y hacer crecer la evidencia sin límite. `/remind` sí tiene 10 minutos de espera y tope diario por este motivo | El fix es un tope nuevo (una respuesta 429 que hoy no existe en esas rutas): decisión D-17 |
| F2-79 | `signature-handoff.ts:201-218` | medio | **El pase de firma por SMS o WhatsApp no tiene tope por organización.** El teléfono lo elige quien tiene el link, en cualquier país; los topes son por destinatario y por destino. Con 50 destinatarios por sobre son 500 mensajes por día por sobre, también a números de tarifa especial. El código por SMS (OTP) sí tiene tope por organización | Tope nuevo y, si se quiere, restricción de prefijos de país: decisión D-17 |
| F2-80 | `white-label/routes.ts:724,434-440` | bajo | Sin tope de dominios de correo ni de sub-marcas por organización; el listado de sub-marcas hace unas 7 consultas por marca, sin paginar | Topes de producto: D-17 |

#### Sospechas sin confirmar (de los revisores; no las verifiqué)

- `storage-export.ts:471-485`: la carpeta de Drive se resuelve con llamadas a Drive dentro de una transacción con la
  conexión bloqueada; con una ruta de 150 segmentos y varias pruebas a la vez se podría agotar el pool de la base.
- `custom-domains.ts`: la caché de dominios es por proceso; si el barrido corre en el worker, la API sigue resolviendo
  un dominio dado de baja hasta 60 s.
- `anchors.ts:59`: cada ancla de texto distinta vuelve a leer el PDF entero (500 anclas × 10 documentos, sin medir).
- `experience.ts:828`: confirmar una firma presencial pide sólo el token, no la cookie de la sesión del anfitrión.
- `audit.ts:215-232`: un inicio de sesión fallido anónimo escribe un evento en todas las organizaciones de la cuenta.
- `packages/shared/src/white-label.ts:44`: `{{constructor}}` en una plantilla de texto de la marca imprime una función
  heredada (cosmético, sólo en plantillas propias).

#### Observaciones de producto (no son bugs)

- `telegramChatId` libre en los destinatarios: una organización puede escribir, con el bot de la plataforma, a
  cualquier chat que lo haya iniciado. WhatsApp sale a cualquier número, limitado sólo por el cupo de sobres.
- El nombre de la organización va como nombre visible sobre la dirección de la plataforma, y el mensaje del sobre puede
  llevar URLs que el cliente de correo convierte en links.
- La verificación de un dominio acepta que apunte a la plataforma por registro A: detrás de IPs compartidas (CDN, ALB)
  ese control lo pasa cualquier dominio de esas IPs; el TXT sigue siendo obligatorio.
- En el host de la plataforma, las páginas de firma y de formularios aplican nombre, textos y CSS de la marca de quien
  envía; hoy no hay navegación desde ahí hacia el inicio de sesión.
- La política de KMS sugerida para BYOK liga la clave al bucket compartido de la celda, no a la organización.

#### Sin hallazgos

- `embed.ts`: código de un solo uso de 5 minutos, token de sesión derivado en vez del link permanente, orígenes del
  iframe siempre dentro de los autorizados; la emisión pasa por el control de acceso al sobre.
- Multi-tenant y roles en todo el bloque: sin IDOR; la visibilidad restringida de sobres y plantillas se respeta en
  listados, búsqueda y envío masivo; una ruta autenticada que cambia datos y no tiene política propia se rechaza.
- Correo: todo el HTML escapado, links siempre al dominio de la plataforma o de la organización, sin inyección de
  cabeceras (el revisor probó CRLF en asunto, nombres, remitente y reply-to). `ses-feedback` verifica la firma de SNS,
  el tópico y que el certificado sea de `amazonaws.com`.
- Dominios propios: TXT con token aleatorio más CNAME o A, raíces de la plataforma reservadas, certificados a pedido
  sólo por loopback, sesión aislada por host, ningún link armado con la cabecera `Host`.
- Marca blanca: colores, fuentes y URLs por lista blanca; CSS propio sin `url(` ni `@import`; logos por firma real y
  SVG servidos con `sandbox`; vista previa con origen opaco.
- Exportación y BYOK: credenciales cifradas y nunca devueltas, S3 por el guard anti-SSRF en cada conexión, fallo
  cerrado si la clave se deshabilita.
- Descarga de documentos por URL: guard anti-SSRF, sin redirecciones, tamaño acotado. Fórmulas: parser propio, sin
  `eval`, con ciclos validados.

### 2.9 Fase 2, bloque 8: paquetes, SDKs, web, integraciones, infraestructura y scripts

Lo último de la Fase 2. Dos revisores de sólo lectura:

- Uno leyó enteros `packages/shared` (7.047 líneas), `packages/xades`, `packages/firmador`, `packages/sdk-node`,
  `sdks/python`, `infra/` y los scripts operativos (`deploy-dev.sh`, `dast.sh`, `mantenimiento.sh` y su prompt, los
  hooks, `qa.sh`, `mutacion.sh`). No leyó los `scripts/e2e-*.mjs` (pruebas).
- El otro revisó `apps/web/src` (47.606 líneas) e `integrations/` (11.461). **La web no se leyó entera línea por
  línea.** Se leyeron enteros `lib/`, el cliente HTTP y la sesión, el enrutador, todas las páginas públicas y del
  firmante (`Signer`, `SignatureHandoff`, `PublicForm`, `PublicAgreements`, `Verify`, `Auth`, `Password`,
  `InviteAccept`, `OAuthConsent`, `Firmador`) y los componentes que usan; el resto de la consola autenticada se
  recorrió con búsquedas dirigidas (HTML inyectado, navegación, `postMessage`, almacenamiento, `window.open`).
  `Negotiations.tsx`, que usa la página pública de la contraparte, quedó sólo por búsqueda (la miré yo: sin sumideros).
  De las integraciones se leyeron enteros el complemento de Office, `lib/`, el paquete MCP, `build.mjs` y los
  conectores de Kommo, Zapier y n8n; el resto, por búsqueda. No se leyeron `power-automate/`, `gemini-*`, `chatgpt/`.

En la web no hay ningún `dangerouslySetInnerHTML`, `innerHTML` ni `eval`.

#### Corregido

| # | Dónde | Severidad | Qué pasaba | Fix | Test |
|---|---|---|---|---|---|
| F2-85 | `packages/xades/src/index.ts:499-528` (`verifyXml`) | **alto** | **Verificar un XML con muchas referencias bloqueaba la API decenas de segundos.** Por cada `<ds:Reference>` se volvía a parsear el documento entero: 200 KB con 200 referencias, 39,7 s; con 2.000, 26 s (medido por el revisor). Lo dispara cualquier credencial por `POST /v1/xml/verify` (cuerpo de hasta 6 MB) y por `/v1/xml/sign` si la entrada ya trae una firma | A lo sumo 16 referencias por firma y una sola `URI=""`; el documento se parsea una vez y el índice de Id se arma una vez | `packages/xades/test/xades.test.ts`, «XML hostil», visto fallar (100 KB con 60 referencias: 6,1 s → 87 ms) |
| F2-86 | `packages/shared/src/agreements-engine.ts:510-592` (`renderTemplate`) | **alto** | **Una plantilla de 43 bytes bloqueaba la API 20 s.** El presupuesto de render no contaba las vueltas de un `{{#each}}` de cuerpo vacío ni los elementos de un arreglo que no imprimen nada: `{{#each a}}{{#each a}}{{/each}}{{/each}}` con 16 KB de datos. Cualquier miembro, por `POST /v1/document-templates/render` | Esas vueltas y esos elementos se cobran al presupuesto que ya existía | `apps/api/test/auditoria-motor.test.ts`, visto fallar (3,2 s y 7 s) |
| F2-87 | `packages/xades/src/index.ts:326,460,479,510` | medio | **El parser de XML escribía en el log el contenido del XML ajeno**: 176 KB mal formados eran 4,2 MB de log, con valores de atributos (un DNI, p. ej.). Datos personales en logs | Parser con manejador de errores propio, que no registra contenido; un XML mal formado da un error tipado | Mismo archivo de xades, visto fallar |
| F2-91 | `packages/firmador/src/sources/pkcs11.ts:43-50` | medio | **El Firmador cargaba un módulo nativo desde cualquier `node_modules` de las carpetas superiores** (`C:\node_modules`, `/home/node_modules`): otro usuario de la máquina que lo plantara ejecutaba código como la víctima al elegir «Token USB». En Windows no se verificó quién puede crear esa carpeta | El binario empaquetado lo carga sólo de la carpeta del ejecutable, por ruta absoluta | `packages/firmador/test/firmador.test.ts`, visto fallar; el revisor además armó el binario real y lo probó con y sin el módulo al lado |
| F2-81 | `apps/web/src/lib/api.ts:177-188` (`assertSafePath`) | bajo | El control que impide que un parámetro de la URL con `..` mande un pedido con sesión a otra ruta de la API se salteaba con un tabulador o un salto de línea (`.%09.`), que el navegador quita antes de resolver. No se encontró ninguna acción que se dispare sola al abrir el link | Se rechazan los caracteres de control y los espacios en la ruta | La web no tiene tests unitarios: verificado con el script del revisor (antes, `DELETE /v1/api-keys/123`; ahora, `invalid_path`) |
| F2-82 | `EnvelopeExperience.tsx:11`, `EnvelopeEdit.tsx:77`, `Documents.tsx:808`, `integrations/office/src/taskpane.js:11` | bajo | Cuatro copias del regex de correo cuadrático (20.000 caracteres pegados: 1,4 s con la pestaña colgada) | `isEmailShaped` pasó a `packages/shared` y la usan la API y la web (una sola definición); en el complemento de Office, tope de largo | Cubierto por los tests de `isEmailShaped` |
| F2-83 | `integrations/connectors/zapier/triggers/envelopeEvents.js:102`, `n8n/.../CalaSignTrigger.node.ts:161` | bajo | Los conectores de Zapier y n8n aceptaban cualquier POST a la URL del webhook si no tenían un secreto guardado | Sin secreto, el evento se descarta (el alta siempre lo guarda) | `integrations/test/connectors.mjs` (Zapier); n8n sin test del caso |
| F2-84 | `integrations/connectors/n8n/nodes/GenericFunctions.ts:18-21` | bajo | El conector de n8n mandaba la API key a la URL base que tuviera la credencial, también `http://` o con una ruta | Sólo `https://host` (o `http://localhost`), como el paquete MCP | Mismo archivo |
| F2-88 | `packages/xades/src/index.ts:534-536` | bajo | Un certificado Ed25519 en la firma hacía fallar la verificación con un 500 | Devuelve «firma inválida» con el motivo | Mismo archivo de xades, visto fallar |
| F2-89 | `packages/sdk-node/src/index.ts:1045`, `sdks/python/calasign/webhooks.py:41` | bajo | Con el secreto vacío (una variable de entorno sin definir), los dos SDK daban por válida una firma armada sin conocer nada | Secreto vacío: error de configuración | Tests de los dos SDK, vistos fallar |
| F2-90 | `sdks/python/calasign/client.py:234,320` | bajo | El SDK de Python seguía redirecciones reenviando la API key a otro host o de https a http. Hoy ninguna ruta redirige | No sigue redirecciones | `sdks/python/smoke_test.py`, visto fallar |
| F2-92 | `packages/shared/src/white-label.ts:44` (`fillTemplate`) | bajo | `{{constructor}}` en un texto de la marca imprimía una función heredada | Sólo claves propias | `apps/api/test/auditoria-motor.test.ts`, visto fallar |

Cambios de comportamiento observable: `verifyXml` da por inválida una firma con más de 16 referencias; los SDK lanzan
con el secreto de webhook vacío; el SDK de Python falla si la URL base redirige (p. ej. una `http://` que el proxy
pasaba a https); los conectores de Zapier y n8n descartan eventos si no tienen secreto; el de n8n rechaza una URL
base que no sea https.

#### Encontrado y no corregido

| # | Dónde | Severidad | Qué pasa | Por qué no se tocó |
|---|---|---|---|---|
| F2-93 | `scripts/mantenimiento.sh:103-110,135,141,149,157`, `scripts/mantenimiento/prompt.md` | **alto** | **El mantenimiento automático sube a `origin/main` y despliega sin revisión humana, y el control que lo valida corre código que el propio agente pudo cambiar.** El agente corre en modo automático con el usuario del puesto, con su perfil de AWS y sus credenciales de git al alcance, y lee texto de terceros (fichas de npm, avisos de `pnpm audit` y osv, resultados del DAST, mensajes de reglas públicas). `qa.sh --e2e` y `deploy-dev.sh` se ejecutan desde el worktree del agente: un commit que toque `scripts/qa.sh`, `scripts/deploy-dev.sh`, un test o `package.json` corre con credenciales de AWS y como root en la instancia. La lista de herramientas prohibidas es por prefijo y no es una frontera. El token de la sesión queda exportado para lo que corre después | Es cómo está armada tu automatización: decisión D-18. Lo mínimo: push a una rama con PR en vez de a `main`, o abortar si el cambio toca `scripts/`, `infra/`, `package.json`, el lockfile, `CLAUDE.md` o `.gitleaks*`; correr QA y deploy desde la versión de `main`; quitar el token del entorno después del agente; un usuario de sistema sin `~/.aws` |
| F2-95 | `integrations/claude-code/plugin/commands/send.md:3`, `status.md:3` | medio | El plugin de Claude Code trae `curl` preautorizado y lee texto de PDFs y respuestas de la API con asuntos y nombres de terceros: una inyección de instrucciones en ese contenido podría hacer correr `curl` hacia cualquier host con la API key, sin pedir permiso. No reproducido (depende del modelo) | Quitar la preautorización cambia la experiencia del plugin (pide permiso en cada llamada): decisión D-18 |
| F2-96 | `integrations/office/src/auth.js:14-17,46,70`, `integrations-static.ts:14-44` | bajo | El complemento de Office guarda un token de larga vida en `localStorage` del mismo origen que la consola, y sus páginas tienen una CSP más laxa. Hoy no hay cómo explotarlo; un XSS futuro en el origen se llevaría esa credencial | Servirlo desde un subdominio propio es infraestructura: D-18 |
| F2-97 | `packages/shared/src/integrations.ts:106-246` (`wildcardOriginOk`) | bajo | La lista de sufijos públicos no cubre mercados propios: acepta `https://*.com.do`, `*.com.hn`, `*.gob.do`, `*.com.gt`, `*.co.cr` como orígenes para embeber. Sólo lo configura el administrador, contra sus propios firmantes | Recomendado: una regla genérica (ccTLD de dos letras más `com`, `co`, `net`, `org`, `gob`, `gov`, `edu`) o la lista pública de sufijos |
| F2-98 | `packages/firmador/build/build-sea.mjs:29-45` | bajo | El build del Firmador descarga `node` sin verificar el checksum; es el binario que reciben los firmantes | Hace falta fijar los hashes de la versión (red). Recomendado, junto con la firma de código que el archivo ya declara pendiente |
| F2-99 | `infra/dev/main.tf:34,157-165,232-240`, `packages/firmador/src/cli.ts:34,38` | bajo | Infraestructura de dev: el rol de la instancia (que usa la app) puede crear objetos en `backups/`, y un dump con fecha futura saldría como «el último»; `SECRET_KEY` queda en claro en el estado local de Terraform; hay un correo personal en el repo; el Firmador acepta `--password` y `--pin` por línea de comando | Infraestructura y operación: D-18 |
| F2-94 | `apps/web/src/lib/embed.ts:7,22,45`, `integrations/connectors/pipedrive/send.js:144` | bajo | El token de firma (modo embebido) y el JWT de Pipedrive se usan como nombre de clave en `sessionStorage`. Exposición mínima: por pestaña, y el token ya está en la URL | Recomendado: usar un hash |
| F2-100 | `agreements-engine.ts:945-960` (`diffWords`) | bajo | Comparar dos versiones con 5.000 palabras distintas por lado ocupa 0,6 s | Ya está acotado por cantidad de ediciones; bajarlo pide reescribir el algoritmo |
| F2-101 | `packages/xades/src/index.ts`, `evidence.ts:195` | bajo | Residual de F2-85: un XML de 5,5 MB con una sola referencia cuesta unos 8 s (parseo y canonicalización de la librería) | Recomendado: bajar el tope de cuerpo de `/v1/xml/verify` o pasarlo a un worker |

Además, el conector de Make acepta eventos sin secreto y no mira la antigüedad de la entrega; el propio código lo
documenta como deliberado, por compatibilidad con escenarios viejos.

#### Sospechas sin confirmar (de los revisores; no las verifiqué)

- `infra/dev/bootstrap.sh:18,37`: `tar` como root sin `--no-same-owner`; los binarios podrían quedar con el dueño del
  tarball.
- Firmador en Windows: `powershell.exe`, `reg` y `cmd` se invocan por nombre; convendría la ruta absoluta.
- Firmador, `protocol.ts:46,62`: un link `calasign://` con `api=http://127.0.0.1:<puerto>` dispara un GET ciego a un
  servicio local, y localhost es «de confianza» para firmar sin confirmación.
- `/v1/xml/sign` con una firma previa en la entrada: la verificación que devuelve describe la primera firma, no la
  recién creada.
- SDKs, `events.poll`: si el servidor responde «hay más» sin ítems, el bucle no espera.
- El Firmador no muestra el documento, sólo asunto, organización y hash; `pdfdiff.ts` no se auditó a fondo.

#### Sin hallazgos

- `packages/shared`: 89 entradas hostiles de 200 KB contra todas las expresiones regulares de los esquemas (la peor,
  103 ms); orígenes con comodín bien comparados; sin contaminación de prototipos.
- `packages/xades`: sin XXE ni bomba de entidades; Id repetido rechazado; se exige la referencia al documento.
- Firmador: escucha en 127.0.0.1 con token de 192 bits y control de `Host`; no firma un hash arbitrario; el `.p12`
  sólo en memoria; sin autoactualización.
- SDKs: comparación en tiempo constante, tolerancia de 300 s, reintentos sólo de pedidos idempotentes.
- Infraestructura: sin SSH abierto, IMDSv2, `/internal/*` y `/dev/*` restringidas, paquete de deploy verificado por
  hash, secretos por archivo o stdin, backups con permisos cerrados.
- Web: redirecciones validadas, `postMessage` sólo al origen autorizado y sin datos sensibles, sesión sólo en cookie,
  `Referrer-Policy: no-referrer` en las páginas con token, enlaces externos con `noopener`.

### 2.10 Segunda pasada: hallazgos que habían quedado «no corregidos»

A pedido del dueño del producto («corregir todo»), una segunda pasada sobre lo que los bloques anteriores habían
dejado como recomendado. Se corrigió lo que se puede corregir sin cambiar el esquema, sin borrar datos y sin rehacer
una pieza grande; lo demás sigue en «Requiere decisión». Las filas de abajo reemplazan a las de sus bloques.

Los seis de `packages/pdf` y los de `xades`, el motor de plantillas, los SDK y el Firmador (§2.9) los implementaron
dos agentes en worktrees propios, con el mismo método (test visto fallar, fix mínimo); revisé sus diffs antes de
integrarlos y todo pasó por el mismo QA.

| # | Severidad | Qué se hizo | Test |
|---|---|---|---|
| F2-46 | medio | Al llevar un sello a B-LT, una respuesta OCSP sólo se incrusta y da por cubierto el certificado si da un estado para ese certificado y ese emisor; si no, se sigue con la CRL y se informa el faltante | `packages/pdf/test/auditoria-validacion.test.ts`, visto fallar |
| F2-47 | medio | Las anotaciones ocultas en pantalla que se imprimen (`/F 36` y variantes) se quitan al sanear. No se verificó con pdf.js que sólo se dibujen al imprimir: el test mira las anotaciones del PDF guardado | `packages/pdf/test/auditoria-pendientes.test.ts`, visto fallar |
| F2-48 | medio | Un stream comprimido que termina en un bloque dañado descuenta del tope lo que produjo (antes, 20 streams ocupaban 7 s). Cambio visible: un stream estructural dañado que produce más de 16 MB antes de romperse se rechaza | Mismo archivo, visto fallar (7,4 s) |
| F2-49 | medio | El tope de lectura de contenido marcado es por documento (64 MB), no por formulario. Un documento legítimo con más que eso recibe el cierre genérico que ya existía | Mismo archivo, visto fallar (16 s) |
| F2-78 | medio | Reenviar la copia final: una vez cada 10 minutos por destinatario y 5 en 24 horas (`copy_resent_recently`, `copy_resend_daily_limit`). Correcciones de un sobre: 20 en 24 horas (`corrections_daily_limit`). Son respuestas 429 nuevas | `apps/api/test/auditoria-topes.test.ts`, visto fallar |
| F2-79 | medio | El pase de firma por SMS o WhatsApp tiene tope por organización y hora (al principio, el mismo de los códigos OTP; desde D-17, uno propio de 100: `HANDOFF_MAX_PER_TENANT_HOUR`, §2.16). No se restringieron prefijos de país | `apps/api/test/signature-import-handoff.test.ts`, visto fallar |
| F2-50 | bajo | El validador marca como débil una firma RSA-PSS con SHA-1 y avisa si el certificado del firmante no tiene uso de firma. Cambio visible: una firma PSS con SHA-1 deja de contar como válida y de confianza en el resumen. No se mira el uso extendido de clave (una firma hecha con el certificado de una TSA sigue sin aviso) | `packages/pdf/test/auditoria-validacion.test.ts`, visto fallar |
| F2-51 | bajo | Se quitan `/AlternatePresentations` y `/Renditions`, la base de los enlaces relativos, la acción `/PA` no permitida y los enlaces que no sean `http`, `https`, `mailto`, `tel` o `www.` (los relativos pierden el destino; la anotación queda) | `packages/pdf/test/auditoria-pendientes.test.ts`, visto fallar |
| F2-80 | bajo | Tope de 20 dominios de correo y 100 sub-marcas por organización (`too_many_email_domains`, `too_many_brands`). El listado de sub-marcas sigue sin paginar | `apps/api/test/auditoria-topes.test.ts` |
| F2-70 | bajo | Una cláusula propuesta por la contraparte no puede sumar variables ni marcas de firma que el texto actual no tiene (400 `not_negotiable`) | `apps/api/test/agreements-hardening.test.ts`, visto fallar |
| F2-71 | bajo | `/mcp` resuelve la credencial antes de leer el cuerpo | `apps/api/test/auditoria-topes.test.ts`, visto fallar |
| F2-61 | bajo | El texto único para «destino interno o inexistente» se usa también en el CRM (TOTVS), los pasos HTTP de workflows y la descarga de documentos por URL; se actualizó el ejemplo del OpenAPI. Limitar los puertos de los webhooks sigue en D-15 | Cubierto por el test de F2-58 |
| F2-19 | bajo | Si el correo de una invitación no sale, la invitación queda creada y auditada y la respuesta trae el link con `emailSent: false` (campo nuevo, opcional) en vez de un 500 | `apps/api/test/auditoria-invitacion.test.ts`, visto fallar (500) |
| F2-32 | bajo | Un documento que no se puede sellar no se informa dos veces si la cola repite el job | `apps/api/test/finalize-invalid-pdf.test.ts`, visto fallar |
| F2-21 | bajo | El filtro SCIM se recorta antes del regex | Sin test nuevo: los de SCIM siguen pasando |
| F2-6 | bajo | Si el `ROLLBACK` falla, la conexión se descarta en vez de volver al pool | Sin test: sólo ocurre con node-postgres, y la suite corre sobre PGlite |
| F2-8 | bajo | El borrado definitivo en S3 pagina las versiones | Sin test: no hay un S3 en la suite |

Siguen sin corregir, con su motivo:

- **Requieren decisión** (esquema, evidencia, máquina de estados, borrado de datos o infraestructura): F2-5, F2-16,
  F2-17, F2-18, F2-26, F2-27, F2-28, F2-33, F2-44, F2-45, F2-57, F2-69, F2-93, F2-95, F2-96, F2-99.
- **No se pueden reproducir en la suite** (dependen de Postgres real con varias conexiones o de inyectar una falla
  entre el commit y el cliente): F2-20, F2-29, F2-31. Corregirlos sin poder verlos fallar va contra la regla del repo.
- **Trampa latente o sin impacto**: F2-7 (nadie lo usa así), F2-9 (ningún llamador pasa un valor con `toJSON`
  propio), F2-10 y F2-22 (informativos), F2-30 (archivos que quedan sin borrar si falla el borrado posterior al
  commit: hace falta decidir en qué tabla de pendientes se anotan), F2-94, F2-97, F2-98, F2-100, F2-101.

### 2.11 Fase 3: lógica duplicada

La Fase 1 y los bloques de la Fase 2 dejaron anotados los candidatos. Se unificó lo que era seguro unificar sin
cambiar el resultado; lo demás queda listado, sin tocar.

| Qué | Dónde | Qué se hizo |
|---|---|---|
| Validación de «tiene forma de correo» | Cinco copias del mismo regex en la API (`identity/sso.ts` ×2, `identity/scim.ts`, `agreements/workflows.ts` ×2), una en `connectors/providers.ts` y tres en la web | **Unificado**: `isEmailShaped` en `packages/shared`, usada por la API, los conectores y la web (F2-11, F2-63, F2-82). Además de duplicado, el regex era cuadrático |
| Enmascarado de correos en textos | `lib/redact.ts` (`maskEmails`) y `notifications/outbound.ts` (`scrubPii`) | **Unificado**: las dos usan `replaceEmails` (F2-1) |
| Texto del error de destino no permitido | `webhooks.ts`, `notify-integrations.ts`, `storage-export.ts`, `crm/index.ts`, `agreements/workflows.ts`, `pdf-source.ts` armaban el mensaje cada uno | **Unificado**: `destinationErrorText` (F2-58, F2-61, F2-77) |
| Error al cliente cuando falla el proveedor de pagos | Seis sitios en `billing/payments.ts` y `billing/subscriptions.ts` | **Unificado**: `providerFailure` (F2-59) |
| Celda de CSV sin inyección de fórmulas | `modules/audit.ts:356` y `modules/agreements/common.ts:221` (`csvCell`) | **No se tocó**: no producen lo mismo (la de auditoría pone comillas siempre; la otra, sólo si hacen falta). Unificarlas cambia el archivo que descarga el cliente |
| Lectura de `process.env` | 22 archivos fuera de `config.ts` | **No se tocó**: casi todos son scripts, tests y arranque; centralizarlo es un cambio amplio y sin efecto visible. Recomendado si se toca `config.ts` |
| Regex de correo en el complemento de Office | `integrations/office/src/taskpane.js:11` | **No se unificó**: es JavaScript suelto que no importa `packages/shared`; quedó con tope de largo |
| Listas de tipos de archivo admitidos (`ATTACHMENT_CONTENT_TYPES`, `BRAND_*_TYPES`) | `packages/shared` y la API | Revisado: la API importa las de `shared`; no hay copia |

### 2.12 Fase 4: bugs

No fue una fase aparte: cada bug encontrado en la Fase 2 se trató con la regla del pedido (primero el test que lo
reproduce, después el fix), y en cada fila de «Corregido» consta el test y si se lo vio fallar. Los pocos que no
tienen test propio lo dicen en su fila, con el motivo (cambios sólo de log, código que sólo corre contra Postgres real
o S3, o la web, que no tiene suite unitaria).

### 2.13 Fase 5: seguridad

La revisión de seguridad se hizo dentro de la Fase 2, archivo por archivo, con estos focos; acá va el resumen por
tema y lo que se verificó aparte.

| Tema | Resultado |
|---|---|
| **Secretos en el repo y en el historial** | **Nada que rotar.** gitleaks sobre los 558 commits del historial, con la configuración del repo: sin hallazgos. Con las reglas por defecto y sin las excepciones del repo: 99 coincidencias, todas `generic-api-key` en tests y scripts e2e (claves inventadas). Nunca se versionó un `.env`, una clave privada, un `.p12` ni un estado de Terraform. Queda anotado que `SECRET_KEY` está en claro en el estado local de Terraform, fuera del repo (F2-99) |
| **Inyección** | SQL siempre parametrizado; los `ILIKE` escapan `%` y `_`; ningún `ORDER BY` armado con entrada. Sin `eval` ni `new Function` en la API, la web ni los motores de plantillas y fórmulas. Inyección en strings de PDF, corregida (F2-40). CSV con fórmulas neutralizadas. Sin inyección de cabeceras de correo (probado con CRLF) |
| **Autenticación y autorización** | Toda ruta filtra por organización; una ruta autenticada que cambia datos y no tiene política propia se rechaza por defecto. Sin IDOR en ningún bloque. Corregidos: cupo de intentos al desactivar 2FA (F2-13), hash de contraseña truncado (F2-3), OCSP forjado (F2-35), dominios verificados que no se podían revocar (F2-75). Pendiente de decisión: revocación de OAuth contra emisiones simultáneas (F2-16) |
| **Validación de entradas** | Es donde estuvo casi todo lo grave: la mayoría de los hallazgos críticos, altos y medios son entradas chicas que costaban segundos o minutos de CPU, o memoria sin tope (regex cuadráticos, cuentas declaradas por quien manda el archivo, filas × columnas). Ver la tabla §2.0 |
| **Cabeceras, CORS, CSRF, cookies** | CSP sin `unsafe-inline` y `frame-ancestors 'none'` salvo en el modo embebido (orígenes autorizados por organización); control de origen para la cookie además de `SameSite=Lax`; CORS abierto sólo en OAuth y MCP, sin credenciales; `Referrer-Policy: no-referrer`; sesión aislada por host en los dominios propios. Sin hallazgos |
| **SSRF** | El guard resuelve y conecta en la misma resolución y resistió 27 entradas hostiles; todos los pedidos a URLs del cliente pasan por él. Sin hallazgos de fondo; se unificó el texto del error para no delatar el DNS interno |
| **Dependencias** | `pnpm audit --prod`: 8 avisos, 7 moderados y 1 bajo (`react-router`, `node-forge`, `glob`, `minimatch`), más uno alto ignorado a propósito en `package.json` (`GHSA-mrhx-c7xc-m3w5`). Son los que el repo ya sigue en `seguridad-y-cumplimiento.md` §5.1 con su regla de esperar 14 días desde la publicación; no se actualizó nada en esta pasada |
| **Logs** | Tokens y correos enmascarados en los logs de la API. Corregido: el parser de XML escribía contenido ajeno (F2-87), el detalle del proveedor de pagos llegaba al cliente (F2-59), el error de una finalización se guardaba con correos (F2-25) |
| **Mínimo privilegio** | Las rutas `/dev/*` que crean o ejecutan algo sólo existen en el entorno local; `/internal/*` sólo por loopback. Pendiente de decisión: el mantenimiento automático con credenciales de AWS y de git al alcance (F2-93) y los permisos del rol de la instancia sobre los backups (F2-99) |

### 2.14 Fase 6: calidad

| Medida | Antes (`70187ce`) | Después |
|---|---|---|
| ESLint | 0 errores, 2 avisos | 0 errores, 2 avisos (los dos `exhaustive-deps` que el repo acepta) |
| Trinquete (`check-calidad.mjs`) | `any` 1.163, `catch` vacío 109 | `any` 1.161, `catch` vacío 107; baseline regenerado en los commits donde bajó |
| Tests de `apps/api` | 1.382 | 1.435 |
| Tests de `packages/pdf` | 202 | 237 |
| Tests de `packages/xades` | 12 | 20 |
| Tests de `packages/firmador` | 29 | 31 |
| Tests de `packages/sdk-node` | 42 (más 4 que piden red) | 44 (más 4) |
| Mutation testing | api 95, pdf 38, sdk 96 (pisos) | api 95,82; pdf 38,93; sdk 97,47 |

- **Cobertura: no se midió.** El repo no tiene un proveedor de cobertura instalado y medirla exige sumar
  `@vitest/coverage-v8` (dependencia nueva, D-7). El repo mide la calidad de los tests con mutation testing, que sí
  se corrió.
- **Warnings: no se persiguió el cero.** Los 2 avisos de ESLint y los `any` del trinquete son deuda medida y aceptada
  en `decisiones-de-diseno.md` (D-2); se bajó lo que se tocó.
- **Tests de lo que no los tenía**: los que se agregaron cubren lo corregido (9 archivos `auditoria-*.test.ts` y
  casos sumados a suites existentes). No se escribieron tests para lógica que no se tocó.
- **CI (D-6): propuesta, sin implementar.** Hoy el QA corre por timers en una máquina. Lo que propongo:
  1. En cada push y PR: `./scripts/qa.sh` (typecheck, Prettier, ESLint, trinquete, códigos de error, `pnpm audit`,
     SAST con Semgrep y gitleaks, Vitest de todos los paquetes e integraciones). Unos 10 minutos.
  2. En el PR hacia `main`, además: `./scripts/qa.sh --e2e` (las 23 suites e2e, los SDK contra la API y Playwright).
     Unos 20 minutos.
  3. Nocturno, como hoy: `sast.sh --completo`, `dast.sh` y mutation testing.
  4. `main` protegida: sin push directo, con el punto 2 en verde. Esto además resuelve la mitad de F2-93 (el
     mantenimiento automático no podría subir a `main` sin pasar por un PR).

### 2.15 Fase 7: pentest

Sólo contra entornos propios y no productivos, como pide el alcance: la API efímera local (PGlite temporal) y el
código del repo. No se mandó nada a `dev.calasign.com` ni a producción, ni a sistemas de terceros. Nada destructivo.

| Qué | Resultado |
|---|---|
| **DAST activo** (`scripts/dast.sh`: OWASP ZAP importa el OpenAPI y ataca cada ruta autenticado, contra una API efímera en `127.0.0.1:4196`; inyección, XSS, path traversal, SSRF, cabeceras) | **Sin alertas de riesgo alto.** Dos medias, ya aceptadas con su motivo en `scripts/dast/aceptadas.tsv`: CORS abierto en `/oauth/*` y `.well-known` (a propósito, sin credenciales) y `WWW-Authenticate: Basic` en el endpoint de tokens (es `client_secret_basic` de OAuth). Una baja (XSS en JSON, confianza baja: respuestas `application/json` con `nosniff`) y cinco informativas. Corrido sobre la rama con todos los fixes |
| **Pruebas dirigidas de los revisores** | Cada hallazgo confirmado de la Fase 2 salió de un intento concreto contra el código: unos 50 scripts de reproducción (archivos hostiles, entradas de tamaño adverso, 27 variantes de SSRF, 89 entradas contra las expresiones regulares de los esquemas, CRLF en cabeceras de correo, firmas y respuestas OCSP forjadas, links armados contra el cliente web). Lo que funcionó está en la tabla §2.0; lo que no, en «Sin hallazgos» de cada bloque |
| **Aislamiento entre organizaciones** | La suite del repo que prueba cada id del OpenAPI con una credencial de otra organización (`tenant-isolation-*.test.ts`) pasa en la rama; ningún revisor encontró un IDOR |
| **Lo que no se hizo** | Pentest de caja negra contra un entorno desplegado (dev queda fuera salvo que lo confirmes; el QA nocturno ya le corre el modo pasivo), pruebas de carga o de agotamiento, y los flujos que dependen de un tercero real (Stripe, Mercado Pago, proveedores de identidad, CRM): esos se revisaron leyendo el código y con simuladores |

### 2.16 Después del informe: decisiones que se fueron resolviendo

Una por vez, a pedido del dueño del producto, cada una con su verificación, su commit y su merge a `main`.

| Fecha | Decisión | Qué se hizo | Verificación | Qué queda |
|---|---|---|---|---|
| 1-Dic-2026 | D-18, F2-93 (mantenimiento automático) | `scripts/mantenimiento.sh`: si los commits del agente tocan `scripts/`, `infra/`, un `package.json`, `CLAUDE.md`, `.claude/`, `.github/` o la configuración de gitleaks, no hay push a `main` ni deploy: se sube la rama `mant/<fecha>` y se abre un PR. Con eso el QA y el deploy corren siempre con los scripts de `main`. Además: el agente y el QA corren sin credenciales de AWS en el entorno, y el token de la sesión se quita del entorno al terminar el agente | El control de rutas (`--requiere-revision`) probado con siete casos en un repo de prueba; `qa.sh --e2e` verde corrido con ese mismo entorno sin AWS. **El camino completo (agente, PR, deploy) no se ejecutó**: corre con el timer de las 07:30 | El agente sigue corriendo con el usuario del puesto (puede leer `~/.aws` y las credenciales de git), y un cambio sólo del lockfile, de un test o de código de la app sigue yendo a `main` y a dev sin revisión si el QA pasa. Para cerrarlo: un usuario de sistema aparte y `main` protegida en GitHub. El timer instalado usa el script del checkout principal, así que toma el cambio con el merge |
| 1-Dic-2026 | D-12, F2-26 (sobres trabados en `finalizing`) | `POST /v1/envelopes/:id/void` acepta un sobre en `finalizing` cuando lo último que pasó es `envelope.finalize_failed` y no hay un job de finalización pendiente o corriendo (si no, 409 `finalize_in_progress`). El evento `envelope.voided` lleva `previousStatus: "finalizing"`; a quienes ya firmaron les llega un aviso con otro texto (el documento no se completó y su firma quedó sin efecto). La web muestra «Anular» junto a «Reintentar finalización» | `apps/api/test/auditoria-anular-finalizing.test.ts`, visto fallar (4 casos); QA con `--web` | Los eventos que faltan en la evidencia (F2-27, F2-28) siguen en D-12 |
| 1-Dic-2026 | D-12, F2-27 y F2-28 (eventos que faltaban en la evidencia) | Quitar un adjunto registra `recipient.attachment_removed` (campo, nombre y hash del archivo quitado). Borrar el certificado de la organización registra, en cada sobre enviado que lo usaba, `envelope.seal_options_updated` con `reason: "certificate_deleted"` y el nombre del certificado; los borradores no llevan evento. De paso, el `UPDATE` que les quita el sello filtra por organización | `apps/api/test/auditoria-eventos-evidencia.test.ts`, visto fallar (2 casos); QA completo | Nada: D-12 queda cerrada |
| 1-Dic-2026 | D-13, F2-33 (índices para la pasada de archivos huérfanos) | Migración `0129_file_references_idx`: índice por `file_id` en `documents`, `template_documents`, `agreements`, `negotiations` e `identity_captures`, con `CREATE INDEX CONCURRENTLY IF NOT EXISTS` y sin transacción, como pide el estándar para tablas grandes. Es aditiva: el código anterior anda igual con los índices | `apps/api/test/auditoria-indices.test.ts`, visto fallar sin la migración; QA completo | Nada: D-13 queda cerrada. La frecuencia de la pasada no se tocó |
| 1-Dic-2026 | D-11, F2-17 y F2-18 (verificación de identidad abandonada) | Los estados `abandoned` y `expired` de Veriff y `expired` de Truora ya no son un rechazo: la verificación queda `expired` con motivo `provider_abandoned` o `provider_expired`, se registra `recipient.identity_expired` (no `identity_failed`), no consume un intento y el firmante puede volver a empezar; la web le muestra el motivo en los tres idiomas. La consulta del firmante que trae el mismo «en revisión» ya guardado no renueva `updated_at` | `apps/api/test/identity-kyc-enforcement.test.ts` (2 casos nuevos), vistos fallar; QA completo y de navegador | Nada: D-11 queda cerrada. Los eventos ya escritos no se tocan |
| 2-Dic-2026 | Dependencias: `GHSA-x8j4-g9rr-8j87` (alta, `react-router` 6, publicada el 1-Dic-2026) | Cortaba `pnpm audit` y, con él, el QA y el deploy. En lugar de aceptarla se migró la web a `react-router` 7.18.5: la dependencia pasa de `react-router-dom` a `react-router` y los 39 archivos importan de ahí (`RouterProvider`, de `react-router/dom`). Sin cambios en las rutas | `pnpm audit --prod --audit-level high` vuelve a pasar; `tsc` de la web, QA completo, `--web` y `--e2e` | Nada |
| 2-Dic-2026 | D-15, F2-57 (una organización con webhooks lentos ocupaba todos los workers) | Cupo de trabajos de la cola `webhook` en curso por organización al tomar trabajos (`infra/queue.ts`): por defecto 2, `WORKER_WEBHOOK_TENANT_CAP` lo cambia y 0 lo apaga. Sin cambio de esquema: las entregas llevan `tenantId` en el payload y la toma cuenta las que están en curso. El filtro va también en la búsqueda de candidatos, para que un atraso grande de una organización no deje la toma vacía para las demás | `apps/api/test/auditoria-cupo-webhooks.test.ts`, visto fallar sin el cambio; `queue.test.ts` y los tests de webhooks y celdas; QA completo | Es un tope blando (dos workers que toman a la vez pueden pasarse un instante) y las entregas encoladas antes del deploy no cuentan. Con un atraso de decenas de miles de entregas la toma lee el payload de cada candidato descartado: si se mide lenta, el paso siguiente es una columna `tenant_id` en `jobs`. Limitar los puertos de los webhooks sigue abierto en D-15 |
| 2-Dic-2026 | D-16, F2-69 (la purga de una negociación dejaba texto negociado) | La purga vacía también `clause_overrides` (negociación y versiones). La vista de una negociación purgada ya no vuelve a renderizar la plantilla: sigue dando 200 con los metadatos y `dataPurgedAt`, sin texto, bloques ni cláusulas (la web ya muestra el aviso). En workflows, la purga deja enmascaradas las credenciales de los pasos HTTP en la copia de los pasos del run (encabezados, URL y cuerpo) | Test nuevo en `apps/api/test/agreements-fixes.test.ts`, visto fallar sin el cambio; tests de acuerdos, negociaciones y workflows; QA completo | Se conservan a propósito la copia de la plantilla y de sus cláusulas (texto propio de la organización) y el PDF subido: borrarlos no tiene vuelta y es política de retención. Las negociaciones purgadas antes de este cambio conservan sus `clause_overrides` (la purga no vuelve a pasar por ellas), aunque la vista ya no los muestra. Sigue abierto en D-16 si una cláusula propuesta por la contraparte puede traer variables o marcas de firma |
| 2-Dic-2026 | D-9, F2-5 (el hash de la cadena no cubría `actor_label`) | Versión 2 de la fórmula para los eventos nuevos: suma `actor_label`, `envelope_id` y `v: 2`. Los eventos ya escritos no se tocan: el verificador (`verifyRows`) acepta cada evento con la fórmula que reproduce su hash, y una cadena puede tener un tramo v1 y otro v2. Sin columna nueva. El archivo de evidencia que se exporta a sistemas externos trae `hashVersion` por evento y la receta de las dos versiones | `apps/api/test/evidence-chain.test.ts` (cambiar `actor_label` o `envelope_id` de un evento v2 rompe la cadena; una cadena v1 sigue verificando y encadena eventos v2), visto fallar sin el cambio; tests de evidencia, verificación y certificado; QA completo con e2e | En los eventos anteriores al cambio el nombre sigue sin estar cubierto (no se pueden recalcular). Volver a una versión anterior de la API haría ver como rotas las cadenas con eventos v2. Una futura anonimización a pedido tendrá que contemplar que el nombre ahora entra en el hash |
| 4-Dic-2026 | D-14, F2-44 (el detector de cambios posteriores a una firma daba por inocuos tres ataques) | El xref se lee ahora con las reglas de pdf.js 4.10 (`packages/pdf/src/viewer-xref.ts`, que sigue a su `XRef`, `Lexer` y `Parser`): cola de secciones con el `/XRefStm` y su `/Prev`, la primera entrada de cada objeto gana, números y comentarios como los lee el visor, entradas sin relleno, generación de cada entrada, y los objetos comprimidos por posición dentro del stream. Los objetos con `/Type /ObjStm` o `/XRef` ya no se saltean. Lo que no se puede decidir igual que el visor cuenta como cambio (`content`) o como PDF ambiguo, nunca como «sin diferencias». De paso salieron tres cosas que no estaban en el hallazgo: un contenido que el xref de lo firmado no lista (o lista libre, o con otra generación) y una revisión posterior hace aparecer; y un **falso positivo que ya existía**: una revisión posterior escrita con un xref stream con predictor (lo que usan Acrobat, iText, PDFBox y qpdf) daba `content`, porque pdf-lib no aplica predictores | `packages/pdf/test/auditoria-detector-xref.test.ts`: cada ataque se comprueba primero contra pdf.js (lo firmado muestra un texto y el documento completo, otro) y después contra el detector; 10 de los 17 casos iniciales fallaban antes del cambio. `auditoria-detector-corpus.test.ts`: PDFs de Ghostscript (tabla, xref stream con streams de objetos, linealizado) y los del sistema, con una revisión posterior escrita de cuatro formas y dos firmas encadenadas: ninguno da falso positivo. Las baterías que ya estaban (`revisions-attacks`, `ambiguous`) siguen pasando; QA completo con e2e verde salvo `pnpm audit`, que cortó un aviso nuevo de `cross-spawn` (D-19) | El corpus es chico (16 PDFs, de Ghostscript y cairo): no hay PDFs firmados por Acrobat, iText ni firmadores gubernamentales en esta máquina. `PDF_CORPUS_DIR=<carpeta>` suma los que se dejen ahí al mismo test: conviene correrlo con PDFs reales de clientes antes de confiar en que no hay falsos positivos. Si pdf.js cambia sus reglas de lectura en una versión nueva, hay que revisar `viewer-xref.ts` |
| 4-Dic-2026 | D-14, F2-45 (las CRL de más de ~50 KB no se podían leer) | Lector propio y acotado (`packages/pdf/src/crl.ts`): la lista de revocados se recorre byte a byte, sin armar el árbol de asn1js (que corta en 10.000 nodos), y a pkijs se le da la misma CRL sin esa lista. La firma se sigue verificando sobre el `TBSCertList` original, con todas sus entradas. Tope de 64 MB | Test nuevo en `packages/pdf/test/tsa-revocation.test.ts` con una CRL de 5.000 entradas: encuentra al revocado con su motivo, da por bueno al que no está, y rechaza la CRL con un byte cambiado o con otro emisor. Visto fallar sin el cambio | Nada |
| 11-Dic-2026 | D-10, F2-16 (una revocación no alcanzaba a los tokens que se estaban emitiendo en ese instante) | Candados de transacción por organización, usuario, app y familia (`modules/oauth-locks.ts`): los canjes (código, refresh, client_credentials) y el código de la pantalla de consentimiento toman el compartido, y las revocaciones (desconectar la app, cerrar todas las sesiones, restablecer la contraseña, la 2FA, la baja de un miembro, el cambio de IdP, el PATCH y la revocación de una app, `/oauth/revoke`) el exclusivo, antes de su UPDATE; el canje relee con el candado tomado el código, el token, la app o la sesión. El PATCH de una app corre en una transacción | `apps/api/test/auditoria-oauth-revocaciones-pg.test.ts`, contra un Postgres 18 real y descartable (`test-support/pg-real.ts`): un trigger frena el canje después de insertar y la revocación arranca en ese momento; los 5 casos fallaban sin el cambio (el par nuevo quedaba vigente). Los 28 archivos de OAuth, sesiones y SSO sobre PGlite; QA completo | `qa.sh` exige ahora binarios de Postgres (`CALASIGN_PG_REAL=0` lo deja saltear). La revocación por reúso de un código solo toma la familia de los tokens ya emitidos con él |
| 11-Dic-2026 | D-17, F2-78, F2-79 y F2-80 (topes de envío) | El usuario confirmó los números de la segunda pasada: reenviar la copia final una vez cada 10 minutos por destinatario y 5 en 24 horas, 20 correcciones por sobre en 24 horas, 20 dominios de correo y 100 sub-marcas por organización. El pase de firma por SMS o WhatsApp deja de compartir el tope por organización de los códigos OTP (1000 por hora) y tiene uno propio de 100 por hora (`config.signatureHandoff`, `HANDOFF_MAX_PER_TENANT_HOUR`): el teléfono lo elige quien tiene el link. Misma respuesta `429 handoff_send_limit` | `apps/api/test/signature-import-handoff.test.ts`, visto fallar (con el tope de los OTP, el envío 101 de la hora salía) | No se restringen prefijos de país |

---

## 3. Requiere decisión

Lo que no se ejecuta sin que lo decidas. D-1 a D-5 y D-8 eran del método de trabajo y ya las resolviste al aprobar
las propuestas de la Fase 0; quedan como constancia. Siguen abiertas D-6, D-7, D-15 y D-18 (D-9, D-10, D-11, D-12, D-13, D-14, D-16, D-17 y D-19 se resolvieron, y en parte D-15; §2.16).

**Estado al 10-Dic-2026.** D-19 se resolvió aceptando hasta el 12-Dic-2026 las dos altas de `cross-spawn`, y con eso entraron a `main` y a dev D-14 (F2-44 y F2-45) y el mantenimiento del 9-Dic (PR #4: `node-forge` 1.4.4, el puerto libre de ZAP y el candado del QA nocturno). D-16 quedó cerrada el mismo día: el usuario confirmó la regla de F2-70 para las cláusulas de la contraparte. El 11-Dic-2026 se resolvió D-10 (F2-16), con un test contra un Postgres real, y D-17: el usuario confirmó los topes de envío y el pase de firma tiene un tope propio de 100 mensajes por hora por organización. Sigue el resto (D-15 puertos, D-6, D-7, D-18) a medida que se confirmen. El 12-Dic-2026 vencieron las tres excepciones de `cross-spawn` y se sacaron de `ignoreGhsas`: quedó en 7.1.1, sólo en el lockfile (`seguridad-y-cumplimiento.md` §5.1).

| # | Tema | Por qué no lo resuelvo solo |
|---|---|---|
| D-1 | **Alcance de la revisión línea por línea (Fase 2).** Son ~195.000 líneas; el código de producto son ~125.000. Propongo ir por riesgo: primero `infra/`, `lib/`, acceso y sesiones, firma y evidencia, `packages/pdf`, cobro y webhooks; después el resto de la API; al final la web, las integraciones y los scripts | Recorrer todo con el mismo detalle lleva varias sesiones; el orden cambia qué se encuentra primero |
| D-2 | **«Sin warnings» contra las reglas del repo.** ESLint admite 2 avisos de `exhaustive-deps` y el trinquete parte de 1.164 `any` y 109 `catch` vacíos, medidos y aceptados en `decisiones-de-diseno.md`. Propongo bajar lo que tenga fix seguro y regenerar el baseline, sin perseguir el cero | Llevar los `any` a cero es un refactor de tipos de todo el repo, con riesgo de cambiar comportamiento |
| D-3 | **PR contra la convención del repo.** `contribuir.md` dice que todo entra a `main` con `merge --ff-only` desde un worktree; el pedido es un PR desde la rama. Voy a abrir el PR al final y no mergear | Quién mergea y cómo es decisión del usuario |
| D-4 | **Worktrees y ramas viejas** (15 `worktree-agent-*`, 16 `mant/*`, `oauth-docs`, `var/pglite.broken-20261021`) | Pueden tener trabajo sin mergear de otras sesiones; borrarlos no es reversible |
| D-5 | **Herramienta de código muerto (Fase 1).** `knip` no está instalado. Agregarlo como dependencia de desarrollo cambia el lockfile; la alternativa es correrlo con `pnpm dlx` sin tocar el repo | El repo tiene una regla de esperar 14 días desde la publicación de una versión antes de adoptarla |
| D-6 | **CI.** No hay workflows; el QA corre por timers en esta máquina. La Fase 6 pide proponer uno | Las suites tardan ~17 min y usan PGlite y Playwright; el costo y qué corre en cada push se decide antes de escribirlo |
| D-7 | **Cobertura.** No está configurada. Medirla exige sumar `@vitest/coverage-v8` (dependencia nueva) | Misma regla de dependencias que D-5 |
| D-8 | **Pentest (Fase 7).** Sólo contra la API efímera local que levanta `qa.sh`. `dev.calasign.com` queda fuera salvo el modo pasivo que ya corre el QA nocturno | Dev es un entorno propio, pero dynamic-form ya usa CalaSign para un cliente (argos-seguros, `ARQUITECTURA.md` §9): antes de atacarlo hay que confirmar contra qué entorno apunta |
| D-9 | **Resuelta (§2.16).** **Qué cubre el hash de la evidencia (F2-5).** Sumar `actor_label` (y el id del sobre) al hash de cada evento, con una versión nueva de la fórmula para los eventos futuros | Cambia el formato de la evidencia legal y el verificador tiene que entender las dos versiones; los eventos existentes no se pueden reescribir |
| D-10 | **Resuelta el 11-Dic-2026 (§2.16)**, con un Postgres real para el test (el usuario instaló `postgresql-18`). **Revocaciones de OAuth contra emisiones simultáneas (F2-16).** Un candado compartido que tomen los canjes y bloqueen las revocaciones, y el PATCH de scopes dentro de una transacción | No se puede probar sobre PGlite: hace falta un test contra un Postgres real, que hoy la suite no tiene. Tocar siete puntos de revocación sin ese test es arriesgado |
| D-11 | **Resuelta (§2.16).** Abandonar la verificación de identidad consume un intento (F2-17, F2-18).** Tratar `expired` y `abandoned` del proveedor como vencimiento sin intento | Cambia qué eventos quedan en la evidencia y cuándo se bloquea a un firmante: es una regla de producto |
| D-12 | **Resuelta (§2.16).** Sobres trabados en `finalizing` y eventos que faltan (F2-26, F2-27, F2-28). Permitir anular un sobre cuya finalización falló sin arreglo posible (y mostrarlo en la web), y registrar en la evidencia que se quitó el sello de empresa o un adjunto | Cambia la máquina de estados del sobre, la API pública y qué eventos tiene la evidencia; anular un sobre que todos firmaron avisa a los firmantes |
| D-13 | **Resuelta (§2.16).** Índices para la pasada de archivos huérfanos (F2-33).** Una migración con índices en `documents(file_id)` y las otras tres columnas, o correr la pasada una vez por hora | Es un cambio de esquema |
| D-14 | **Resuelta (§2.16).** **Detector de cambios después de una firma y lectura de CRL grandes (F2-44, F2-45).** Rehacer el recorrido del xref de `revisions.ts` con las reglas de pdf.js y que falle cerrado; un lector de CRL acotado (las anotaciones que sólo se ven al imprimir, F2-47, ya se quitaron en la segunda pasada) | Son los tres cambios de más riesgo de falsos positivos sobre PDFs legítimos: conviene hacerlos como un trabajo aparte, con su batería de PDFs reales, y no dentro de una pasada de auditoría |
| D-15 | **El cupo quedó resuelto (§2.16); siguen abiertos los puertos y el mensaje.** Cupo de la cola por organización y puertos de los webhooks (F2-57).** Que una organización no pueda ocupar todos los workers con webhooks lentos: cupo por organización o endpoint al tomar trabajos, o un pool aparte; si los webhooks salen sólo a 443; y si el mensaje «resuelve a una dirección interna» se unifica también en el resto de la API | El cupo necesita una columna nueva en `jobs` (esquema) o cambiar cómo se despliegan los workers; limitar puertos puede romper integraciones de clientes |
| D-16 | **Resuelta.** La purga, en §2.16 (2-Dic-2026). Lo que puede proponer la contraparte lo confirmó el usuario el 10-Dic-2026: la regla que ya estaba en la segunda pasada (F2-70: reescribir el texto sí; sumar variables, bucles o marcas de firma que el texto actual no tiene, no, con 400 `not_negotiable`). **Qué borra la purga de una negociación y qué puede proponer la contraparte (F2-69).** Si al purgar se vacían también las cláusulas aceptadas, las copias de plantilla, el PDF subido y los pasos guardados de un workflow, y si la vista de una negociación purgada da 410; y si una cláusula propuesta por la contraparte puede traer variables o marcas de firma | Es política de retención de datos (borrar de más no tiene vuelta) y reglas de la negociación |
| D-17 | **Resuelta el 11-Dic-2026 (§2.16):** el usuario confirmó los números y el pase de firma tiene un tope propio de 100 por hora por organización; no se restringen prefijos de país. **Topes de envío (F2-78, F2-79, F2-80): ya puestos en la segunda pasada (§2.10), con números elegidos por el auditor; falta que los confirmes.** Espera y tope diario para reenviar la copia final y para las invitaciones que reencola una corrección de canales (como ya tiene `/remind`); tope por organización del pase de firma por SMS o WhatsApp, y si se restringen prefijos de país; tope de dominios de correo y de sub-marcas por organización | Son límites nuevos de la API pública (respuestas 429 que hoy no existen) y sus números son de producto |
| D-18 | **Automatización e infraestructura (F2-93, F2-95, F2-96, F2-99). F2-93 quedó mitigado (§2.16); falta lo de abajo que no es del script.** El mantenimiento automático que sube a `main` y despliega sin revisión (push a una rama con PR, o abortar si toca `scripts/`, `infra/`, dependencias o `CLAUDE.md`; QA y deploy desde la versión de `main`; sin el token ni `~/.aws` al alcance del agente); `curl` preautorizado en el plugin de Claude Code; el complemento de Office en el mismo origen que la consola; permisos del rol de la instancia sobre los backups y `SECRET_KEY` en el estado de Terraform | Es cómo están armados tu puesto, tu automatización y tu cuenta de AWS: no es código de la aplicación |
| D-19 | **Cerrada el 12-Dic-2026: `cross-spawn` 7.1.1 y las excepciones fuera de `ignoreGhsas`.** **Resuelta el 10-Dic-2026: se aceptan las dos altas hasta el 12-Dic-2026** (`GHSA-m6qr-m48x-3xhh` y `GHSA-w3gc-668g-rf8f`, la segunda aparecida el 9-Dic, arreglo en 7.1.1), en `ignoreGhsas` y en la fila de `cross-spawn` de §5.1. **Aviso nuevo de `cross-spawn`: `GHSA-m6qr-m48x-3xhh` (alto, publicado el 4-Dic-2026).** Inyección de argumentos en Windows al lanzar procesos; llega por `apps/api > @modelcontextprotocol/sdk@1.32.1 > cross-spawn@7.0.6` y se arregla en 7.1.0, igual que `GHSA-ghv9-86vm-4v8m`, aceptado hasta el 12-Dic-2026. Propuesta: sumarlo a `pnpm.auditConfig.ignoreGhsas` y a la misma fila de `seguridad-y-cumplimiento.md` §5.1, con la misma fecha de salida. La alternativa es subir `cross-spawn` a 7.1.0 ya, salteando la regla de los 14 días | Es una excepción de seguridad nueva. La API corre en Linux y no usa el cliente stdio del SDK, pero aceptar un aviso alto lo decide el dueño del producto. Hasta entonces `pnpm audit` corta el QA y el deploy de cualquier cambio |
