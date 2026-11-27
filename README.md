# Respaldo de Guesty en Supabase

Repositorio de respaldo del código que sincroniza el historial de reservaciones de Guesty (y de los sistemas previos a Guesty) hacia una base de datos en Supabase.

> **El código en producción vive en Supabase** (Edge Functions). Este repo es solo una copia de respaldo. Si cambias algo en Supabase, actualiza también este repo.

- **Responsable / cuenta:** tipoligono@poligonocapital.com (cuenta con la que se configuró todo: Supabase, Guesty Open API y GitHub)
- **Objetivo:** tener un respaldo completo del historial de reservas, independiente de Guesty.

## Cómo funciona

```
pg_cron (diario, 00:00 UTC)
        │  HTTP POST
        ▼
Edge Function: sync-guesty-all   ──►  Guesty Open API
        │                              (guests, owners, listings, reservaciones)
        ▼
Tablas en Supabase (upsert por id)
```

1. `pg_cron` ejecuta el job `guesty-daily-sync` todos los días a las `0 0 * * *` (UTC).
2. El job llama a la Edge Function `sync-guesty-all`.
3. La función obtiene un token OAuth de Guesty (se guarda en `api_tokens` y se reutiliza hasta 10 min antes de expirar).
4. Sincroniza en este orden: **guests → owners → listings → reservations**. Cada paso es independiente: si uno falla, los demás continúan y la función responde con status 500 y el detalle en `errors`.

## Qué se sincroniza

| Tabla | Endpoint de Guesty | Alcance |
|---|---|---|
| `guests` | `GET /v1/guests` | Completo en cada corrida |
| `owners` | `GET /v1/owners` | Completo en cada corrida |
| `listings` | `GET /v1/listings` | Completo en cada corrida |
| `reservations` | `GET /v1/reservations-v3/search` + `GET /v1/guest-folio/overview` + `GET /v1/payments` | Solo lo modificado en los últimos 7 días (`lastUpdatedAt`) |

Todo se guarda con `upsert` por `id`, así que **el historial anterior nunca se borra**: la sincronización solo agrega o actualiza registros. Cada tabla conserva la respuesta original de Guesty en la columna `raw_payload` (jsonb).

[Completar: cómo y cuándo se cargó el historial de los sistemas previos a Guesty.]

### Reservaciones: de dónde sale cada dato

- **Datos de la reserva** (fechas, estatus, fuente, huésped, listing): `reservations-v3/search`.
- **Dinero** (`host_payout`, `total_taxes`, `commission`, `cleaning_fee`, `host_service_fee`, `currency`, fecha de cancelación): `guest-folio/overview` (hasta 200 reservaciones por llamada).
- **Pagos** (`total_paid`, `balance_due`): `payments` (una llamada por reservación).
- `raw_payload` de reservaciones incluye la reservación más las claves `folio` y `payments`.

## Base de datos

Tablas: `guests`, `owners`, `listings`, `reservations`, `api_tokens`.

Relaciones importantes (foreign keys):

- `reservations.listing_id → listings.id` (obligatorio)
- `reservations.guest_id → guests.id`
- `listings.owner_id → owners.id`
- `owners.guest_id → guests.id`

Si una reservación apunta a un listing que no existe en `listings`, se omite y queda una advertencia en la respuesta. Si el huésped no existe, se guarda sin `guest_id`.

La función llama a la función SQL `update_listings_owner_id()` después de sincronizar listings.

## Configuración

Variables de entorno de la Edge Function (Supabase → Edge Functions → Secrets):

| Variable | Obligatoria | Descripción |
|---|---|---|
| `GUESTY_CLIENT_ID` | Sí | Client ID de la app OAuth en Guesty Open API |
| `GUESTY_CLIENT_SECRET` | Sí | Client secret de la misma app |
| `SUPABASE_URL` | Sí | La inyecta Supabase automáticamente |
| `SUPABASE_SERVICE_ROLE_KEY` | Sí | La inyecta Supabase automáticamente |
| `RESERVATIONS_LOOKBACK_DAYS` | No (7) | Días hacia atrás que se re-sincronizan |
| `FETCH_PAYMENTS` | No (`true`) | `false` omite `/payments` (más rápido, pero `total_paid` y `balance_due` no se actualizan) |

**No guardes llaves ni secretos en este repo.**

## Despliegue y ejecución manual

Desplegar:

```bash
supabase functions deploy sync-guesty-all --project-ref <PROJECT_REF>
```

Ejecutar una vez a mano (terminal):

```bash
curl -i -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/sync-guesty-all" \
  -H "Authorization: Bearer <LLAVE>" \
  -H "Content-Type: application/json" \
  -d '{}'
```

También se puede usar el botón **Test** de la función en el dashboard de Supabase.

La respuesta trae `stats` (registros procesados por tabla), `errors` y `warnings`. Revisa `warnings` después de cualquier cambio.

## Cron

Job `guesty-daily-sync` (`cron.job`), horario `0 0 * * *` (UTC). Llama a la función con un POST y un timeout de 300 segundos.

Nota: con `PERFORM http(...)` el cron ignora la respuesta, así que un error 500 de la función no aparece como fallo en `cron.job_run_details`. Se puede cambiar el comando del job para que lance una excepción si el status es 400 o mayor.

## Migración a la API v3 de Guesty (noviembre 2026)

Guesty retira los endpoints legacy `/v1/reservations` y sus webhooks el **1 de marzo de 2027**. Este proyecto ya usa la API nueva (`reservations-v3`, `guest-folio`, `payments`), por lo que no depende de ellos.

Diferencias respecto a la versión anterior:

- El campo `money` ya no se usa; el dinero sale de `guest-folio` y `payments`.
- `cancellation_reason` ya no se actualiza (la API nueva no lo trae); lo guardado antes se conserva.
- `raw_payload` de reservaciones tiene la estructura nueva. Consultas que lean `raw_payload->'money'` deben actualizarse.
- `listing_id` sale de `stay[0].listingId`. En propiedades multi-unidad apunta a la unidad, no al listing padre (`parentListingId`).

Referencias: [Changelog](https://open-api-docs.guesty.com/changelog) · [Guía de migración de reservaciones](https://open-api-docs.guesty.com/docs/reservation-migration)

## Limitaciones conocidas

- Guests, owners y listings se descargan completos en cada corrida. Si la lista de huéspedes crece mucho, vigilar el tiempo de ejecución (límite de la función en Supabase).
- Las reservaciones modificadas hace más de `RESERVATIONS_LOOKBACK_DAYS` días no se actualizan hasta que cambien de nuevo en Guesty. Si el cron falla varios días seguidos, hay que correr la función a mano o ampliar temporalmente esa variable.
- El formato exacto de la respuesta de `/payments` no está documentado públicamente; el código lee `totalPaid` y `balanceDue` con rutas alternativas. Si los montos dejan de cuadrar con Guesty, revisar `raw_payload->'payments'`.

## Estructura del repo

```
.
├── README.md
└── supabase/functions/sync-guesty-all/index.ts   # copia de la Edge Function
```
