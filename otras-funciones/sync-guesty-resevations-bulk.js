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
      console.log("Reusing active OAuth token from database...");
      return tokenRow.access_token;
    }
  }

  console.log("Requesting new OAuth token from Guesty...");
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
      const waitTime = retryAfter ? `${retryAfter} seconds` : 'a few hours';
      const errorText = await tokenResponse.text();
      throw new Error(`AUTHENTICATION LOCK (429). Wait: ${waitTime}. Details: ${errorText}`);
    }
    const errorText = await tokenResponse.text();
    throw new Error(`Guesty Auth Error: ${tokenResponse.status} - ${errorText}`);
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

    // Define all requested fields explicitly for Guesty API
    const fields = [
      '_id',
      'confirmationCode',
      'listingId',
      'guestId',
      'status',
      'source',
      'checkIn',
      'checkOut',
      'cancellationDate',
      'cancellationReason',
      'nightsCount',
      'guestsCount',
      'money',
      'createdAt',
      'lastUpdatedAt'
    ].join(' ');

    while (keepFetching) {
      let response: Response | null = null;
      let attempt = 0;
      const maxRetries = 3;

      while (attempt < maxRetries) {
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
          console.log(`Rate limit hit. Sleeping for ${waitTime / 1000}s...`);
          await delay(waitTime);
          attempt++;
        } else if (!response.ok) {
          throw new Error(`Guesty API Error: ${response.status} - ${response.statusText}`);
        } else {
          break; 
        }
      }

      if (!response || !response.ok) {
        throw new Error(`Max retries reached at skip=${skip}.`);
      }

      const data = await response.json();
      const reservations = data.results || data; 

      if (!Array.isArray(reservations) || reservations.length === 0) {
        keepFetching = false;
        break;
      }

      const formattedReservations = reservations.map((res: any) => ({
        id: res._id,
        confirmation_code: res.confirmationCode,
        listing_id: res.listingId,
        guest_id: res.guestId,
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
        created_at: res.createdAt,
        last_updated_at: res.lastUpdatedAt || res.createdAt,
        raw_payload: res 
      }));

      const { error } = await supabase
        .from('reservations')
        .upsert(formattedReservations, { onConflict: 'id' });

      if (error) throw error;

      totalSynced += formattedReservations.length;

      if (reservations.length < limit) {
        keepFetching = false;
      } else {
        skip += limit;
        await delay(1000); 
      }
    }

    return new Response(
      JSON.stringify({ message: "Full historical sync complete", records_synced: totalSynced }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }
});