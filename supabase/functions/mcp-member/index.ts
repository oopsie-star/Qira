// Employee MCP server: personal token → read the person's projects, add
// comments as them. See caller.ts (who), tools.ts (what), and migration
// 20261206000000_member_mcp_tokens.sql (tokens). The operator's mcp-server is
// a separate function and is not affected by anything here.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.8'

import { authenticate, extractToken } from './caller.ts'
import { handleMemberRequest } from './handler.ts'

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

// The Ops page's "check connection" button calls this from the browser.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(status: number, payload: unknown) {
  return new Response(JSON.stringify(payload), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (!supabaseUrl || !serviceKey) return json(500, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Server misconfigured' } })
  if (request.method !== 'POST') return json(405, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed' } })

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const caller = await authenticate(admin, extractToken(request))
  if (!caller) {
    return json(401, {
      jsonrpc: '2.0', id: null,
      error: { code: -32001, message: 'Unauthorized: the Qira MCP token is missing, revoked or expired. Create a new one on the Operations page.' },
    })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return json(200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }

  // Writes go through a client that names the caller (x-qira-actor), so the
  // notification triggers know who acted — the service role has no auth.uid().
  const actingAdmin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { 'x-qira-actor': caller.profileId } },
  })
  const { status, body: out } = await handleMemberRequest(actingAdmin, caller, body)
  return out === null ? new Response(null, { status, headers: CORS }) : json(status, out)
})
