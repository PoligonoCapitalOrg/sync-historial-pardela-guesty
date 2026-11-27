import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const GUESTY_CLIENT_ID = Deno.env.get('GUESTY_CLIENT_ID') ?? ''
const GUESTY_CLIENT_SECRET = Deno.env.get('GUESTY_CLIENT_SECRET') ?? ''

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)

serve(async (req) => {
  try {
    // 1. Get OAuth Access Token from Guesty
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
      const errorText = await tokenResponse.text();
      throw new Error(`Auth Error with Guesty: ${tokenResponse.status} - ${errorText}`);
    }

    const { access_token } = await tokenResponse.json();

    // 2. Fetch limit=1 from Guesty to get count metadata
    const guestyResponse = await fetch('https://open-api.guesty.com/v1/guests?limit=1', {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${access_token}`,
        'Accept': 'application/json'
      }
    });

    if (!guestyResponse.ok) {
      const errorText = await guestyResponse.text();
      throw new Error(`Guesty API error: ${guestyResponse.status} - ${errorText}`);
    }

    const guestyData = await guestyResponse.json();

    // 3. Get actual row count from your Supabase guests table
    const { count: supabaseCount, error: dbError } = await supabase
      .from('guests')
      .select('*', { count: 'exact', head: true });

    if (dbError) throw dbError;

    // 4. Return comparison response
    return new Response(
      JSON.stringify({
        guesty_total_count: guestyData.count || guestyData.total || (Array.isArray(guestyData) ? guestyData.length : 'Check raw_response'),
        supabase_total_count: supabaseCount,
        matches: (guestyData.count || guestyData.total) === supabaseCount,
        raw_guesty_meta: guestyData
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