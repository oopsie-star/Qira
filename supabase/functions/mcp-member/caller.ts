// Who is calling: one employee, identified by their personal MCP token
// (public.member_mcp_tokens, migration 20261206000000). Resolved on every
// request — membership is never cached, so a person removed from a project
// loses access to it at once, and a revoked or expired token stops at once.
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.8'

export interface CallerProject {
  id: string
  key: string
  name: string
}

export interface Caller {
  profileId: string
  email: string
  fullName: string | null
  isSuperAdmin: boolean
  tokenId: string
  tokenLabel: string
  projects: CallerProject[]
  /** Approved extra rights (member_mcp_grants), per project id. Rechecked in SQL at every write. */
  grants: Map<string, Set<GrantScope>>
}

export type GrantScope = 'create_task' | 'change_status'

export function hasGrant(caller: Caller, projectId: string, scope: GrantScope): boolean {
  return caller.grants.get(projectId)?.has(scope) === true
}

const TOKEN_RE = /^qira_[0-9a-f]{64}$/
const TOUCH_EVERY_MS = 5 * 60 * 1000

/**
 * The token from `Authorization: Bearer qira_...`, or — for clients that can
 * only take a URL (Claude.ai / ChatGPT connectors) — from the path
 * `/functions/v1/mcp-member/t/qira_...`. Empty string when neither is there.
 */
export function extractToken(request: Request): string {
  const header = request.headers.get('authorization') ?? ''
  const fromHeader = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
  if (fromHeader) return fromHeader
  const match = new URL(request.url).pathname.match(/\/t\/([^/]+)\/?$/)
  return match ? decodeURIComponent(match[1]) : ''
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The caller, or null for any reason the token does not open the door (same answer for every reason). */
export async function authenticate(admin: SupabaseClient, token: string, now = new Date()): Promise<Caller | null> {
  if (!TOKEN_RE.test(token)) return null

  const { data: row, error } = await admin
    .from('member_mcp_tokens')
    .select('id, profile_id, label, expires_at, revoked_at, last_used_at')
    .eq('token_hash', await sha256Hex(token))
    .maybeSingle()
  if (error) {
    console.error('[mcp-member] token lookup failed', error.message)
    return null
  }
  if (!row || row.revoked_at || new Date(row.expires_at).getTime() <= now.getTime()) return null

  const { data: profile, error: profileError } = await admin
    .from('profiles')
    .select('id, email, full_name, role, approved')
    .eq('id', row.profile_id)
    .maybeSingle()
  if (profileError || !profile) return null
  const isSuperAdmin = profile.role === 'admin'
  // Same bar as the app: an account waiting for approval sees nothing.
  if (!isSuperAdmin && profile.approved !== true) return null

  let projects: CallerProject[]
  if (isSuperAdmin) {
    const { data, error: projectsError } = await admin.from('projects').select('id, key, name').order('created_at')
    if (projectsError) return null
    projects = (data ?? []) as CallerProject[]
  } else {
    const { data: memberships, error: membersError } = await admin
      .from('project_members')
      .select('project_id')
      .eq('profile_id', profile.id)
    if (membersError) return null
    const ids = [...new Set((memberships ?? []).map((m) => m.project_id as string))]
    if (ids.length) {
      const { data, error: projectsError } = await admin.from('projects').select('id, key, name').in('id', ids).order('created_at')
      if (projectsError) return null
      projects = (data ?? []) as CallerProject[]
    } else {
      projects = []
    }
  }

  // Only grants in projects the person is still in count.
  const grants = new Map<string, Set<GrantScope>>()
  const { data: grantRows, error: grantsError } = await admin
    .from('member_mcp_grants')
    .select('project_id, scope')
    .eq('profile_id', profile.id)
    .eq('status', 'approved')
  if (grantsError) console.error('[mcp-member] grants lookup failed', grantsError.message)
  for (const g of grantRows ?? []) {
    if (!projects.some((p) => p.id === g.project_id)) continue
    if (!grants.has(g.project_id)) grants.set(g.project_id, new Set())
    grants.get(g.project_id)!.add(g.scope as GrantScope)
  }

  // Best-effort "last used", at most every few minutes.
  if (!row.last_used_at || now.getTime() - new Date(row.last_used_at).getTime() > TOUCH_EVERY_MS) {
    const { error: touchError } = await admin.from('member_mcp_tokens').update({ last_used_at: now.toISOString() }).eq('id', row.id)
    if (touchError) console.error('[mcp-member] last_used_at update failed', touchError.message)
  }

  return {
    profileId: profile.id,
    email: profile.email,
    fullName: profile.full_name ?? null,
    isSuperAdmin,
    tokenId: row.id,
    tokenLabel: row.label,
    projects,
    grants,
  }
}
