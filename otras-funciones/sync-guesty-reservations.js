import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const GUESTY_CLIENT_ID = Deno.env.get('GUESTY_CLIENT_ID') ?? ''
const GUESTY_CLIENT_SECRET = Deno.env.get('GUESTY_CLIENT_SECRET') ?? ''

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// ==========================================
// FUNCIÓN: RECUPERAR O RENOVAR TOKEN OAUTH
// ==========================================
async function getValidGuestyToken(): Promise<string> {
  const now = new Date();

  const { data: tokenRow } = await supabase
    .from('api_tokens')
    .select('access_token, expires_at')
    .eq('provider', 'guesty')
    .maybeSingle();

  if (tokenRow && tokenRow.expires_at) {
    const expiresAt = new Date(tokenRow.expires_at);
    if (expiresAt.getTime() - now.getTime() > 10 * 60 * 1000) {
      return tokenRow.access_token;
    }
  }

  const tokenResponse = await fetch('https://open-api.guesty.com/oauth2/token', {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: GUESTY_CLIENT_ID,
      client_secret: GUESTY_CLIENT_SECRET
    })
  });

  if (!tokenResponse.ok) {
    if (tokenResponse.status === 429) {
      const retryAfter = tokenResponse.headers.get('Retry-After');
      throw new Error(`Bloqueo de Autenticación (429). Esperar: ${retryAfter} segundos.`);
    }
    const errorText = await tokenResponse.text();
    throw new Error(`Error autenticando con Guesty OAuth: ${errorText}`);
  }

  const tokenData = await tokenResponse.json();
  const accessToken = tokenData.access_token;
  const expiresInSeconds = tokenData.expires_in || 86400; 
  const expiresAt = new Date(now.getTime() + expiresInSeconds * 1000);

  await supabase
    .from('api_tokens')
    .upsert({
      provider: 'guesty',
      access_token: accessToken,
      expires_at: expiresAt.toISOString(),
      updated_at: now.toISOString()
    }, { onConflict: 'provider' });

  return accessToken;
}

serve(async (req) => {
  try {
    // 1. Obtener el token validado (desde BD o solicitando uno nuevo)
    const accessToken = await getValidGuestyToken();

    // 2. Establecer ventana de tiempo (últimos 7 días)
    const targetDate = new Date();
    targetDate.setDate(targetDate.getDate() - 7);
    
    let skip = 0;
    const limit = 100; 
    let keepFetching = true;
    let totalSynced = 0;

    // Campos exactos que necesitamos de la API de Guesty para llenar nuestro esquema
    const fields = [
      '_id', 'confirmationCode', 'listingId', 'guestId', 'status', 'source',
      'checkIn', 'checkOut', 'cancellationDate', 'cancellationReason',
      'nightsCount', 'guestsCount', 'money', 'createdAt', 'lastUpdatedAt'
    ].join(' ');

    // 3. Paginación y Sincronización
    while (keepFetching) {
      let response: Response | null = null;
      let attempt = 0;
      const maxRetries = 3;

      while (attempt < maxRetries) {
        // Incluimos filters=[] para evaluar todas y fields para obtener el desglose financiero
        const url = `https://open-api.guesty.com/v1/reservations?limit=${limit}&skip=${skip}&filters=[]&fields=${encodeURIComponent(fields)}`;

        response = await fetch(url, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Accept': 'application/json'
          }
        });

        if (response.status === 429) {
          const retryAfter = response.headers.get('Retry-After');
          const waitTime = retryAfter ? parseInt(retryAfter, 10) * 1000 : 60000;
          await delay(waitTime);
          attempt++;
        } else if (!response.ok) {
          throw new Error(`Guesty API error al pedir reservas: ${response.statusText}`);
        } else {
          break; 
        }
      }

      if (!response || !response.ok) {
        throw new Error(`Límite de reintentos superado en skip=${skip}.`);
      }

      const data = await response.json();
      const reservations = data.results || data; 

      if (!Array.isArray(reservations) || reservations.length === 0) {
        keepFetching = false;
        break;
      }

      // 4. Filtrar solo las modificadas o creadas en los últimos 7 días
      const recentReservations = reservations.filter((res: any) => {
        const lastUpdated = res.lastUpdatedAt || res.createdAt;
        return new Date(lastUpdated) >= targetDate;
      });

      if (recentReservations.length > 0) {
        // 5. Mapear a la estructura de la base de datos
        const formattedReservations = recentReservations.map((res: any) => ({
          id: res._id,
          confirmation_code: res.confirmationCode,
          listing_id: res.listingId,
          guest_id: res.guestId || null,
          status: res.status,
          source: res.source,
          check_in: res.checkIn,
          check_out: res.checkOut,
          cancellation_date: res.cancellationDate || null,
          cancellation_reason: res.cancellationReason || null,
          nights_count: res.nightsCount || null,
          guests_count: res.guestsCount || null,
          currency: res.money?.currency || 'USD',
          total_paid: res.money?.totalPaid ?? 0,
          host_payout: res.money?.hostPayout ?? 0,
          balance_due: res.money?.balanceDue ?? 0,
          total_taxes: res.money?.totalTaxes ?? 0,
          commission: res.money?.commission ?? 0,
          cleaning_fee: res.money?.cleaningFee ?? 0,
          host_service_fee: res.money?.hostServiceFee ?? 0,
          created_at: res.createdAt,
          last_updated_at: res.lastUpdatedAt || res.createdAt,
          raw_payload: res
        }));

        // 6. Upsert en BD
        const { error } = await supabase
          .from('reservations')
          .upsert(formattedReservations, { onConflict: 'id' });

        if (error) throw error;

        totalSynced += formattedReservations.length;
      }

      // Evaluar siguiente página
      if (reservations.length < limit) {
        keepFetching = false;
      } else {
        skip += limit;
        await delay(1000); 
      }
    }

    return new Response(
      JSON.stringify({ 
        message: "Sincronización diaria exitosa (Últimos 7 días)", 
        records_synced: totalSynced 
      }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (err: any) {
    return new Response(
      JSON.stringify({ error: err.message }), 
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});