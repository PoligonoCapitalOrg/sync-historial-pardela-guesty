import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const GUESTY_CLIENT_ID = Deno.env.get('GUESTY_CLIENT_ID') ?? ''
const GUESTY_CLIENT_SECRET = Deno.env.get('GUESTY_CLIENT_SECRET') ?? ''

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

serve(async (req) => {
  try {
    // 1. Obtener Token OAuth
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
    
    // AQUÍ ESTÁ EL CAMBIO: Extraemos el texto exacto del error de Guesty
    if (!tokenResponse.ok) {
      const errorText = await tokenResponse.text();
      throw new Error(`Error de autenticación con Guesty: ${tokenResponse.status} - ${errorText}`);
    }
    
    const { access_token } = await tokenResponse.json();

    // 2. Descargar Huéspedes (Bulk)
    let skip = 0;
    const limit = 100; 
    let keepFetching = true;
    let totalSynced = 0;

    while (keepFetching) {
      const response = await fetch(`https://open-api.guesty.com/v1/guests?limit=${limit}&skip=${skip}`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${access_token}`, 'Accept': 'application/json' }
      })
      
      if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`Error fetching guests: ${response.status} - ${errorText}`);
      }

      const data = await response.json()
      const guests = data.results || data 
      if (!Array.isArray(guests) || guests.length === 0) break;

      // 3. Mapear a la tabla SQL
      const formattedGuests = guests.map((res: any) => ({
        id: res._id,
        first_name: res.firstName,
        last_name: res.lastName,
        full_name: res.fullName,
        email: res.email,
        phone: res.phone,
        contact_type: res.contactType,
        nationality: res.nationality,
        returning_guest: res.returningGuest || false,
        city: res.address?.city,
        state: res.address?.state,
        country_code: res.address?.countryCode,
        tags: res.tags || [],
        created_at: res.createdAt,
        raw_payload: res
      }))

      // 4. Upsert a Supabase
      const { error } = await supabase.from('guests').upsert(formattedGuests, { onConflict: 'id' })
      if (error) {
        throw new Error(`Error guardando en Supabase: ${JSON.stringify(error)}`);
      }

      totalSynced += formattedGuests.length;
      if (guests.length < limit) keepFetching = false;
      else { skip += limit; await delay(1000); }
    }

    return new Response(JSON.stringify({ message: "Huéspedes sincronizados", records_synced: totalSynced }), { headers: { "Content-Type": "application/json" } })
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { "Content-Type": "application/json" } })
  }
})