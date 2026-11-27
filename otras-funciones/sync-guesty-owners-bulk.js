import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const GUESTY_CLIENT_ID = Deno.env.get('GUESTY_CLIENT_ID') ?? ''
const GUESTY_CLIENT_SECRET = Deno.env.get('GUESTY_CLIENT_SECRET') ?? ''

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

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
      console.log("Reutilizando token OAuth existente...");
      return tokenRow.access_token;
    }
  }

  console.log("Solicitando nuevo token OAuth a Guesty...");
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
      const waitTime = retryAfter ? `${retryAfter} segundos` : 'varias horas';
      const errorText = await tokenResponse.text();
      throw new Error(`BLOQUEO DE AUTENTICACIÓN (429). Esperar: ${waitTime}. Detalle: ${errorText}`);
    }
    const errorText = await tokenResponse.text();
    throw new Error(`Error de autenticación con Guesty: ${tokenResponse.status} - ${errorText}`);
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
    const accessToken = await getValidGuestyToken();

    let skip = 0;
    const limit = 100; 
    let keepFetching = true;
    let totalSynced = 0;

    while (keepFetching) {
      let response: Response | null = null;
      let attempt = 0;
      const maxRetries = 3;

      while (attempt < maxRetries) {
        response = await fetch(`https://open-api.guesty.com/v1/owners?limit=${limit}&skip=${skip}`, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Accept': 'application/json'
          }
        });

        if (response.status === 429) {
          const retryAfter = response.headers.get('Retry-After');
          const waitTime = retryAfter ? parseInt(retryAfter, 10) * 1000 : 60000;
          console.log(`Límite alcanzado en descarga. Esperando ${waitTime / 1000}s...`);
          await delay(waitTime);
          attempt++;
        } else if (!response.ok) {
          throw new Error(`Error Guesty API: ${response.status} - ${response.statusText}`);
        } else {
          break; 
        }
      }

      if (!response || !response.ok) {
        throw new Error(`Máximo de reintentos alcanzado en skip=${skip}.`);
      }

      const data = await response.json();
      const owners = data.results || data; 

      if (!Array.isArray(owners) || owners.length === 0) {
        keepFetching = false;
        break;
      }

      const formattedOwners = owners.map((item: any) => ({
        id: item._id,
        account_id: item.accountId,
        guest_id: item.guestId || null,
        email: item.email || null,
        first_name: item.firstName || null,
        last_name: item.lastName || null,
        full_name: item.fullName || `${item.firstName || ''} ${item.lastName || ''}`.trim() || null,
        phone: item.phone || null,
        business_name: item.businessName || null,
        vat_id: item.vatId || null,
        owner_commission: item.commission ? parseFloat(item.commission) : null,
        listing_ids: Array.isArray(item.listingIds) ? item.listingIds : [],
        active: item.active ?? true,
        created_at: item.createdAt || null,
        deleted_at: item.deletedAt || null,
        raw_payload: item
      }));

      const { error } = await supabase
        .from('owners')
        .upsert(formattedOwners, { onConflict: 'id' });

      if (error) throw error;

      totalSynced += formattedOwners.length;

      if (owners.length < limit) {
        keepFetching = false;
      } else {
        skip += limit;
        await delay(1000); 
      }
    }

    return new Response(
      JSON.stringify({ message: "Sincronización de dueños completa", records_synced: totalSynced }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }
});