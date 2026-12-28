import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { provisionNode } from "./provision.js"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-provision-secret",
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  })
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS })
  }

  // --- auth gate ---
  const secret = req.headers.get("x-provision-secret")
  if (!secret || secret !== Deno.env.get("PROVISION_SECRET")) {
    return json({ error: "Unauthorized" }, 401)
  }

  // --- parse body ---
  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return json({ error: "Invalid JSON body" }, 400)
  }

  const { name, hardware_type, lat, lon, elevation_m, elevation_unit, habitat_type, species_whitelist, owner_id } = body as {
    name: string
    hardware_type: string
    lat: number
    lon: number
    elevation_m?: number
    elevation_unit?: string
    habitat_type: string
    species_whitelist?: string[]
    owner_id?: string
  }

  if (!name || !hardware_type || lat == null || lon == null || !habitat_type) {
    return json({ error: "Missing required fields: name, hardware_type, lat, lon, habitat_type" }, 400)
  }

  // Nodes must be registered to a signed-in steward (the wizard sends their uid).
  if (!owner_id) {
    return json({ error: "Missing owner_id — sign in to register a node" }, 400)
  }

  // SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are auto-injected by Supabase
  const admin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )

  const { status, body: answer } = await provisionNode({
    admin,
    fields: { name, hardware_type, lat, lon, elevation_m, elevation_unit, habitat_type, species_whitelist, owner_id },
    log: console.error,
  })
  return json(answer, status)
})
