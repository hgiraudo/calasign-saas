# Auditoría y refactor — CalaSign SaaS

> Rama `refactor/auditoria-20261128`, creada desde `main` en `70187ce` el 28-Nov-2026, en un worktree propio
> (`~/cala/calasign-auditoria`: el checkout principal lo usan otras sesiones y los timers de QA y mantenimiento).
> Este documento acumula todo lo que encuentre la auditoría. Estado: **Fases 0 (inventario) y 1 (código muerto)
> terminadas**; las fases 2 a 7 todavía no empezaron.
>
> No reemplaza a los documentos que ya existen: la arquitectura está en [`ARQUITECTURA.md`](ARQUITECTURA.md), las
> reglas en [`estandares/`](estandares/README.md) y el pentest interno anterior en
> [`estandares/seguridad-y-cumplimiento.md` §5.3](estandares/seguridad-y-cumplimiento.md). Acá va el mapa medido hoy y
> los hallazgos de esta pasada.

## Índice

- [0. Inventario](#0-inventario)
- [1. Línea base](#1-línea-base)
- [2. Hallazgos](#2-hallazgos)
  - [2.1 Fase 1: código muerto](#21-fase-1-código-muerto)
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
| `apps/api/migrations` | 124 | 2.931 | SQL numerado `0001` a `0128`, 107 `CREATE TABLE` |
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
| `@calasign/web` | react 18, react-dom, react-router-dom 6, pdfjs-dist 4.10, @fontsource/dancing-script; interno: shared |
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
| Worker | `apps/api/src/worker.ts` | Proceso aparte en producción; `WORKER_CONCURRENCY` (4), `SERVED_CELLS` |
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

El trinquete en la línea base: 1.163 `any`, 109 `catch` vacíos, 2 `console` en la API, 1 `TODO` sin fecha, 0
`@ts-ignore`. No hay cobertura medida (ver D-7).

---

## 2. Hallazgos

Formato de cada fila: `archivo:línea` · severidad (crítico, alto, medio, bajo) · qué pasa · fix aplicado o
recomendado · test que lo reproduce. Las líneas son las de `70187ce`.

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
  descifra. Hay que confirmar en la Fase 2 si es a propósito (se conserva el hash como evidencia y la imagen sólo
  para un pedido formal) o si falta el camino de lectura.
- **Variables de entorno sin documentar**: unas 45 que el código lee no aparecen en README, `docs/` ni en el deploy
  (entre ellas `CELLS`, `HOST`, `PORT`, `REMINDERS_*`, `TELEGRAM_LINK_TTL_MINUTES`, `TRUORA_*_URL`,
  `TURNSTILE_VERIFY_URL`, `WORKFLOW_PUBLIC_STARTS_PER_TENANT_HOUR`; el resto son de los e2e). No hay ninguna
  documentada que el código no lea.

#### No cubierto por esta fase

Claves de i18n y clases CSS sin uso en la web (las claves se arman dinámicamente y una búsqueda de texto no las
distingue), rutas de la API que la web no llama (son API pública) y el contenido de `integrations/connectors`,
`integrations/office` e `integrations/site`, que se empaqueta para plataformas externas.

---

## 3. Requiere decisión

Lo que surgió del inventario y no se ejecuta sin que lo decida el usuario.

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
