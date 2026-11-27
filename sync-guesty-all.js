import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const GUESTY_CLIENT_ID = Deno.env.get('GUESTY_CLIENT_ID') ?? ''
const GUESTY_CLIENT_SECRET = Deno.env.get('GUESTY_CLIENT_SECRET') ?? ''

// Opcionales (no necesitas configurarlas, tienen default):
//  RESERVATIONS_LOOKBACK_DAYS: dias hacia atras que se re-sincronizan (default 7)
//  FETCH_PAYMENTS: "false" para NO consultar /payments (mas rapido, pero total_paid y balance_due no se actualizan)
const LOOKBACK_DAYS = Number(Deno.env.get('RESERVATIONS_LOOKBACK_DAYS') ?? '7')
const FETCH_PAYMENTS = (Deno.env.get('FETCH_PAYMENTS') ?? 'true') !== 'false'

const BASE_URL = 'https://open-api.guesty.com/v1'
const PAGE_SIZE = 100
const FOLIO_BATCH_SIZE = 200 // maximo permitido por /guest-folio/overview
const PAYMENTS_CONCURRENCY = 5

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// ------------------------------------------------------------------
// HELPERS
// ------------------------------------------------------------------
const num = (v: any): number | null => {
  const n = typeof v === 'string' ? parseFloat(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

// Devuelve el primer valor existente entre varias rutas posibles ("a.b.c")
const pick = (obj: any, paths: string[]): any => {
  for (const p of paths) {
    let cur = obj
    for (const k of p.split('.')) cur = cur?.[k]
    if (cur !== undefined && cur !== null) return cur
  }
  return undefined
}

// Ver nota en README: validar que este sea el mismo ID que guardas en listings.id
const listingIdOf = (r: any): string | null => {
  const stay0 = Array.isArray(r.stay) ? r.stay[0] : undefined
  return r.listingId ?? stay0?.listingId ?? stay0?.unitId ?? stay0?.unitTypeId ?? null
}

// Devuelve cuales de estos IDs existen en una tabla (para respetar las foreign keys)
async function existingIds(table: string, ids: string[]): Promise<Set<string>> {
  const found = new Set<string>()
  if (ids.length === 0) return found
  const { data, error } = await supabase.from(table).select('id').in('id', ids)
  if (error) throw new Error(`Supabase (${table}): ${error.message}`)
  for (const row of data ?? []) found.add(row.id)
  return found
}

const calcNights = (checkIn: any, checkOut: any): number | null => {
  if (!checkIn || !checkOut) return null
  const a = Date.parse(String(checkIn).slice(0, 10))
  const b = Date.parse(String(checkOut).slice(0, 10))
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  const nights = Math.round((b - a) / 86400000)
  return nights >= 0 ? nights : null
}

// Agrupa filas por las columnas que traen y hace un upsert por grupo.
// Asi, si a una fila le faltan datos (ej. no hubo folio), no se sobreescriben con null los valores ya guardados.
async function upsertGrouped(table: string, rows: Record<string, any>[]) {
  const groups = new Map<string, Record<string, any>[]>()
  for (const row of rows) {
    const signature = Object.keys(row).sort().join(',')
    if (!groups.has(signature)) groups.set(signature, [])
    groups.get(signature)!.push(row)
  }
  for (const group of groups.values()) {
    const { error } = await supabase.from(table).upsert(group, { onConflict: 'id' })
    if (error) throw new Error(`Supabase (${table}): ${error.message}`)
  }
}

// ------------------------------------------------------------------
// 1. TOKEN CACHE SYSTEM
// ------------------------------------------------------------------
async function getValidGuestyToken(forceRefresh = false): Promise<string> {
  const now = new Date();

  if (!forceRefresh) {
    const { data: tokenRow } = await supabase
      .from('api_tokens')
      .select('access_token, expires_at')
      .eq('provider', 'guesty')
      .maybeSingle();

    if (tokenRow?.expires_at && (new Date(tokenRow.expires_at).getTime() - now.getTime() > 10 * 60 * 1000)) {
      return tokenRow.access_token;
    }
  }

  const tokenResponse = await fetch('https://open-api.guesty.com/oauth2/token', {
    method: 'POST',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: GUESTY_CLIENT_ID, client_secret: GUESTY_CLIENT_SECRET })
  });

  if (!tokenResponse.ok) {
    throw new Error(`Error autenticando con Guesty OAuth: ${await tokenResponse.text()}`);
  }

  const tokenData = await tokenResponse.json();
  const expiresAt = new Date(now.getTime() + (tokenData.expires_in || 86400) * 1000);

  await supabase.from('api_tokens').upsert({
    provider: 'guesty',
    access_token: tokenData.access_token,
    expires_at: expiresAt.toISOString(),
    updated_at: now.toISOString()
  }, { onConflict: 'provider' });

  return tokenData.access_token;
}

// ------------------------------------------------------------------
// 2. CLIENTE GUESTY (reintentos en 429/5xx, refresco de token en 401, errores visibles)
// ------------------------------------------------------------------
let currentToken = ''
let tokenRefreshedThisRun = false

async function guestyGet(pathAndQuery: string): Promise<any> {
  const endpoint = pathAndQuery.split('?')[0]
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`${BASE_URL}${pathAndQuery}`, {
      headers: { 'Authorization': `Bearer ${currentToken}`, 'Accept': 'application/json' }
    })
    if (res.ok) return await res.json()

    if (res.status === 401 && !tokenRefreshedThisRun) {
      tokenRefreshedThisRun = true
      currentToken = await getValidGuestyToken(true)
      continue
    }
    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get('retry-after'))
      await delay(retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt)
      continue
    }
    throw new Error(`Guesty ${res.status} en ${endpoint}: ${(await res.text()).slice(0, 300)}`)
  }
  throw new Error(`Guesty: reintentos agotados en ${endpoint}`)
}

// Sincroniza un listado paginado con limit/skip (guests, owners, listings: sin cambios en Guesty)
async function syncList(path: string, table: string, mapper: (item: any) => Record<string, any>): Promise<number> {
  let skip = 0
  let total = 0
  while (true) {
    const data = await guestyGet(`${path}?limit=${PAGE_SIZE}&skip=${skip}`)
    const items = data.results || data
    if (!Array.isArray(items) || items.length === 0) break

    const rows = items.map(mapper)
    await upsertGrouped(table, rows)
    total += rows.length

    if (items.length < PAGE_SIZE) break
    skip += PAGE_SIZE
    await delay(300)
  }
  return total
}

// ------------------------------------------------------------------
// 3. MAPEOS (guests / owners / listings)
// ------------------------------------------------------------------
const mapGuest = (g: any) => ({
  id: g._id,
  first_name: g.firstName || null,
  last_name: g.lastName || null,
  full_name: g.fullName || `${g.firstName || ''} ${g.lastName || ''}`.trim() || null,
  email: g.email || null,
  phone: g.phone || null,
  contact_type: g.contactType || null,
  nationality: g.nationality || null,
  locale: g.locale || null,
  returning_guest: g.returningGuest ?? false,
  city: g.address?.city || null,
  state: g.address?.state || null,
  country_code: g.address?.country || null,
  tags: g.tags || [],
  created_at: g.createdAt || null,
  raw_payload: g
})

const mapOwner = (o: any) => ({
  id: o._id,
  account_id: o.accountId || null,
  guest_id: o.guestId || null,
  email: o.email || null,
  first_name: o.firstName || null,
  last_name: o.lastName || null,
  full_name: o.fullName || `${o.firstName || ''} ${o.lastName || ''}`.trim() || null,
  phone: o.phone || null,
  active: o.active ?? true,
  business_name: o.businessName || null,
  vat_id: o.vatId || null,
  owner_commission: o.commission ? parseFloat(o.commission) : null,
  listing_ids: Array.isArray(o.listings)
    ? o.listings.map((l: any) => typeof l === 'string' ? l : (l.id || l._id || l)).filter(Boolean)
    : [],
  created_at: o.createdAt || null,
  deleted_at: o.deletedAt || null,
  raw_payload: o
})

const mapListing = (l: any) => ({
  id: l._id,
  account_id: l.accountId || null,
  title: l.title || null,
  nickname: l.nickname || null,
  property_type: l.propertyType || null,
  room_type: l.roomType || null,
  accommodates: l.accommodates || null,
  bedrooms: l.bedrooms || null,
  bathrooms: l.bathrooms || null,
  beds: l.beds || null,
  city: l.address?.city || null,
  state: l.address?.state || null,
  country: l.address?.country || null,
  full_address: l.address?.full || null,
  thumbnail_url: l.picture?.thumbnail || l.pictures?.[0]?.thumbnail || null,
  active: l.active ?? true,
  is_listed: l.isListed ?? true,
  currency: l.currency || 'USD',
  base_price: l.prices?.basePrice || 0,
  timezone: l.timezone || null,
  tags: l.tags || [],
  created_at: l.createdAt || null,
  owner_id: l.ownerId || null,
  raw_payload: l
})

// ------------------------------------------------------------------
// 4. RESERVATIONS (API v3: search + guest-folio + payments)
// ------------------------------------------------------------------
const FOLIO_FIELDS = ['currency', 'hostPayout', 'totalTaxes', 'commission', 'channelCommission', 'rawCleaningFee', 'canceledAt'].join(',')

// Dinero: ya no viene dentro de la reservacion, se consulta aparte (hasta 200 por llamada)
async function fetchFolios(ids: string[], warnings: string[]): Promise<Map<string, any>> {
  const result = new Map<string, any>()
  for (let i = 0; i < ids.length; i += FOLIO_BATCH_SIZE) {
    const batch = ids.slice(i, i + FOLIO_BATCH_SIZE)
    try {
      const qs = new URLSearchParams({ reservationIds: batch.join(','), fields: FOLIO_FIELDS })
      const data = await guestyGet(`/guest-folio/overview?${qs}`)
      for (const f of (data.results ?? [])) if (f?.reservationId) result.set(f.reservationId, f)
    } catch (e: any) {
      warnings.push(`guest-folio/overview fallo para un lote: ${e.message}`)
    }
  }
  return result
}

// Pagos: este endpoint solo acepta UNA reservacion por llamada
async function fetchPayments(ids: string[], warnings: string[]): Promise<Map<string, any>> {
  const result = new Map<string, any>()
  for (let i = 0; i < ids.length; i += PAYMENTS_CONCURRENCY) {
    const chunk = ids.slice(i, i + PAYMENTS_CONCURRENCY)
    await Promise.all(chunk.map(async (id) => {
      try {
        const data = await guestyGet(`/payments?reservationId=${encodeURIComponent(id)}`)
        result.set(id, data)
      } catch (e: any) {
        warnings.push(`payments fallo para ${id}: ${e.message}`)
      }
    }))
    await delay(200)
  }
  return result
}

// Detalle completo de reservaciones (GET /reservations-v3, maximo 10 IDs por llamada).
// Se usa solo cuando la busqueda no trae el listing o el huesped.
async function fetchFullReservations(ids: string[], warnings: string[]): Promise<Map<string, any>> {
  const result = new Map<string, any>()
  for (let i = 0; i < ids.length; i += 10) {
    const batch = ids.slice(i, i + 10)
    // No esta documentado si el parametro va separado por comas o repetido: se prueba uno y luego el otro
    const attempts = [
      new URLSearchParams({ reservationIds: batch.join(',') }),
      (() => { const p = new URLSearchParams(); batch.forEach(b => p.append('reservationIds', b)); return p })()
    ]
    let data: any = null
    let lastError = ''
    for (const qs of attempts) {
      try {
        data = await guestyGet(`/reservations-v3?${qs}`)
        break
      } catch (e: any) {
        lastError = e.message
      }
    }
    if (data === null) {
      warnings.push(`GET /reservations-v3 fallo para un lote: ${lastError}`)
      continue
    }
    const list = Array.isArray(data) ? data : (data.results ?? data.reservations ?? data.data ?? [])
    for (const full of (Array.isArray(list) ? list : [])) {
      const fid = full?._id ?? full?.reservationId ?? full?.id
      if (fid) result.set(String(fid), full)
    }
    await delay(200)
  }
  return result
}

async function syncReservations(warnings: string[]): Promise<number> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86400000).toISOString()
  let skip = 0
  let total = 0
  let warnedPaymentsShape = false
  let diagnosticSent = false
  let diagnosticFullSent = false

  while (true) {
    // Filtrado y orden en el servidor: ya no se bajan todas las reservaciones
    const qs = new URLSearchParams({
      'filter[lastUpdatedAt][gte]': since,
      sort: 'lastUpdatedAt',
      limit: String(PAGE_SIZE),
      skip: String(skip)
    })
    const data = await guestyGet(`/reservations-v3/search?${qs}`)
    const searchItems = data.results ?? []
    if (!Array.isArray(searchItems) || searchItems.length === 0) break

    // Si la busqueda no trae listing o huesped, se completa con el detalle de la reservacion
    const idOf = (r: any) => String(r._id ?? r.reservationId ?? r.id ?? '')
    const needFull = searchItems.filter((r: any) => !listingIdOf(r) || !(r.guestId ?? r.bookerId))
    let fullById = new Map<string, any>()
    if (needFull.length > 0) {
      if (!diagnosticSent) {
        diagnosticSent = true
        const s = needFull[0]
        warnings.push(`DIAGNOSTICO busqueda: campos=${Object.keys(s).join(',')} | stay=${JSON.stringify(s.stay)?.slice(0, 300)}`)
      }
      fullById = await fetchFullReservations(needFull.map(idOf).filter(Boolean), warnings)
      const sampleFull = fullById.values().next().value
      if (sampleFull && !diagnosticFullSent) {
        diagnosticFullSent = true
        warnings.push(`DIAGNOSTICO detalle: campos=${Object.keys(sampleFull).join(',')} | stay=${JSON.stringify(sampleFull.stay)?.slice(0, 300)}`)
      }
    }
    const items = searchItems.map((r: any) => ({ ...(fullById.get(idOf(r)) ?? {}), ...r, ...(fullById.has(idOf(r)) && !listingIdOf(r) ? { stay: fullById.get(idOf(r)).stay } : {}) }))

    const ids: string[] = items.map((r: any) => r._id ?? r.reservationId ?? r.id).filter(Boolean)
    const folios = await fetchFolios(ids, warnings)
    const payments = FETCH_PAYMENTS ? await fetchPayments(ids, warnings) : new Map<string, any>()

    // La tabla reservations tiene foreign keys a guests y listings: se verifica que existan
    const knownGuests = await existingIds('guests', [...new Set(items.map((r: any) => r.guestId ?? r.bookerId).filter(Boolean))] as string[])
    const knownListings = await existingIds('listings', [...new Set(items.map(listingIdOf).filter(Boolean))] as string[])

    const rows: Record<string, any>[] = []
    for (const r of items) {
      const id = r._id ?? r.reservationId ?? r.id
      const listingId = listingIdOf(r)
      const guestId = r.guestId ?? r.bookerId ?? null

      if (!id || !listingId) {
        warnings.push(`reservacion omitida (sin id o listing): ${id ?? 'sin id'}`)
        continue
      }
      if (!knownListings.has(listingId)) {
        warnings.push(`reservacion ${id} omitida: listing ${listingId} no existe en la tabla listings`)
        continue
      }

      const checkIn = r.checkIn ?? r.checkInDateLocalized ?? null
      const checkOut = r.checkOut ?? r.checkOutDateLocalized ?? null
      const folio = folios.get(id)
      const pay = payments.get(id)

      const row: Record<string, any> = {
        id,
        confirmation_code: r.confirmationCode || null,
        listing_id: listingId,
        status: r.status || null,
        source: r.source || null,
        check_in: checkIn,
        check_out: checkOut,

        nights_count: num(r.nightsCount) ?? calcNights(r.checkInDateLocalized ?? checkIn, r.checkOutDateLocalized ?? checkOut),
        guests_count: num(r.guestsCount) ?? num(Array.isArray(r.stay) ? r.stay[0]?.guestsCount : undefined),
        created_at: r.createdAt || null,
        last_updated_at: r.lastUpdatedAt ?? r.createdAt ?? null,
        raw_payload: { ...r, folio: folio ?? null, payments: pay ?? null }
      }

      // Si el huesped no esta en la tabla guests se omite guest_id (la reservacion se guarda igual)
      if (guestId) {
        if (knownGuests.has(guestId)) row.guest_id = guestId
        else warnings.push(`reservacion ${id}: huesped ${guestId} no existe en guests, se guardo sin guest_id`)
      }

      // Solo se incluye si viene en la respuesta, para no borrar el historial guardado
      if (r.cancellationReason !== undefined) row.cancellation_reason = r.cancellationReason || null

      // Fecha de cancelacion: viene del folio. Si el folio no llego, no se toca el valor guardado
      const canceledAt = r.canceledAt ?? r.cancellationDate ?? folio?.canceledAt ?? null
      if (canceledAt) row.cancellation_date = canceledAt
      else if (folio) row.cancellation_date = null

      if (folio) {
        row.currency = folio.currency || 'USD'
        row.host_payout = num(folio.hostPayout) ?? 0
        row.total_taxes = num(folio.totalTaxes) ?? 0
        row.commission = num(folio.commission) ?? 0
        row.cleaning_fee = num(folio.rawCleaningFee) ?? 0
        row.host_service_fee = num(folio.channelCommission) ?? 0
      }

      if (pay) {
        const totalPaid = num(pick(pay, ['totalPaid', 'summary.totalPaid', 'paymentSummary.totalPaid', 'data.totalPaid']))
        const balanceDue = num(pick(pay, ['balanceDue', 'summary.balanceDue', 'paymentSummary.balanceDue', 'data.balanceDue']))
        if (totalPaid !== null) row.total_paid = totalPaid
        if (balanceDue !== null) row.balance_due = balanceDue
        if (totalPaid === null && balanceDue === null && !warnedPaymentsShape) {
          warnedPaymentsShape = true
          warnings.push('/payments respondio sin totalPaid ni balanceDue en las rutas esperadas: revisar raw_payload->payments de una reservacion y ajustar pick()')
        }
      }

      rows.push(row)
    }

    if (rows.length > 0) {
      await upsertGrouped('reservations', rows)
      total += rows.length
    }

    const hasMore = data.pagination?.hasMore ?? (items.length === PAGE_SIZE)
    if (!hasMore) break
    skip += PAGE_SIZE
    await delay(300)
  }
  return total
}

// ------------------------------------------------------------------
// MAIN ROUTINE
// ------------------------------------------------------------------
serve(async (_req) => {
  const stats: Record<string, number> = { guests: 0, owners: 0, listings: 0, reservations: 0 }
  const errors: string[] = []
  const warnings: string[] = []
  tokenRefreshedThisRun = false

  try {
    currentToken = await getValidGuestyToken()
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { "Content-Type": "application/json" } })
  }

  // Cada paso es independiente: si uno falla, los demas siguen y el error queda reportado
  const runStep = async (name: string, fn: () => Promise<number>) => {
    try {
      stats[name] = await fn()
    } catch (err: any) {
      console.error(`Paso ${name} fallo:`, err.message)
      errors.push(`${name}: ${err.message}`)
    }
  }

  await runStep('guests', () => syncList('/guests', 'guests', mapGuest))
  await runStep('owners', () => syncList('/owners', 'owners', mapOwner))
  await runStep('listings', () => syncList('/listings', 'listings', mapListing))

  // Actualizamos la relacion listings -> owner_id de forma segura
  const { error: rpcError } = await supabase.rpc('update_listings_owner_id')
  if (rpcError) console.warn("Aviso sobre update_listings_owner_id:", rpcError.message)

  await runStep('reservations', () => syncReservations(warnings))

  if (warnings.length > 0) console.warn(`Advertencias (${warnings.length}):`, warnings.slice(0, 20))

  // Si algo fallo, se responde 500 para que el cron/monitoreo lo detecte
  const body = JSON.stringify({
    message: errors.length === 0 ? "Sincronización global exitosa" : "Sincronización con errores",
    stats,
    errors,
    warnings: warnings.slice(0, 50)
  })
  return new Response(body, { status: errors.length === 0 ? 200 : 500, headers: { "Content-Type": "application/json" } })
});