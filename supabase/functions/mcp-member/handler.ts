// JSON-RPC for the employee MCP server. Kept apart from mcp-server/rpc.ts on
// purpose: that one serves the operator's full tool set and must not change.
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.8'

import type { Caller, GrantScope } from './caller.ts'
import { GRANTED_TOOL_SCHEMAS, MEMBER_INSTRUCTIONS, MEMBER_TOOL_SCHEMAS } from './schema.ts'
import { type FileContent, MEMBER_TOOL_HANDLERS, type MemberToolHandler, ToolError } from './tools.ts'
import { memberCreateTask, memberSetTaskStatus } from './writeTools.ts'

const GRANTED_HANDLERS: Record<keyof typeof GRANTED_TOOL_SCHEMAS, { scope: GrantScope; handler: MemberToolHandler }> = {
  create_task: { scope: 'create_task', handler: memberCreateTask },
  set_task_status: { scope: 'change_status', handler: memberSetTaskStatus },
}

/** Which granted tools this caller has in at least one project, and where. */
function grantedTools(caller: Caller) {
  return (Object.keys(GRANTED_HANDLERS) as (keyof typeof GRANTED_HANDLERS)[]).flatMap((name) => {
    const keys = caller.projects.filter((p) => caller.grants.get(p.id)?.has(GRANTED_HANDLERS[name].scope)).map((p) => p.key)
    return keys.length ? [{ name, keys }] : []
  })
}

type JsonRpcId = string | number | null

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'qira-member', version: '1.0.0' }

const success = (id: JsonRpcId, result: unknown) => ({ status: 200, body: { jsonrpc: '2.0', id, result } })
const failure = (id: JsonRpcId, code: number, message: string) => ({ status: 200, body: { jsonrpc: '2.0', id, error: { code, message } } })

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|scss|js|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|sql|sh|ps1|toml|ini|env|log|svg)$/i

function looksLikeText(file: FileContent): boolean {
  const mime = file.mime_type ?? ''
  return mime.startsWith('text/') || /json|xml|yaml|javascript|svg/.test(mime) || TEXT_EXT.test(file.name)
}

/** A file as MCP content: images as images, text as text, anything else as a base64 resource. */
export function fileToContent(file: FileContent) {
  const meta = { path: file.path, name: file.name, mime_type: file.mime_type, size_bytes: file.size_bytes }
  if (file.mime_type && IMAGE_TYPES.includes(file.mime_type) && file.size_bytes <= 5 * 1024 * 1024) {
    return [{ type: 'text', text: JSON.stringify(meta) }, { type: 'image', data: file.content_base64, mimeType: file.mime_type }]
  }
  if (looksLikeText(file)) {
    try {
      const bytes = Uint8Array.from(atob(file.content_base64), (c) => c.charCodeAt(0))
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return [{ type: 'text', text: JSON.stringify(meta) }, { type: 'text', text }]
    } catch {
      // not UTF-8 after all — fall through to base64
    }
  }
  return [
    { type: 'text', text: JSON.stringify({ ...meta, note: 'Binary file, base64 below. To save it to disk, get_attachment_url + curl is simpler.' }) },
    { type: 'resource', resource: { uri: `qira-file:${encodeURIComponent(file.path)}`, mimeType: file.mime_type ?? 'application/octet-stream', blob: file.content_base64 } },
  ]
}

export async function handleMemberRequest(admin: SupabaseClient, caller: Caller, body: unknown): Promise<{ status: number; body: unknown | null }> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return failure(null, -32600, 'Invalid Request')
  const request = body as { id?: JsonRpcId; method?: unknown; params?: Record<string, unknown> }
  const id = request.id ?? null
  const method = request.method
  if (typeof method !== 'string') return failure(id, -32600, 'Invalid Request — missing method')
  if (!('id' in request) || method.startsWith('notifications/')) return { status: 202, body: null }

  if (method === 'initialize') {
    const asked = typeof request.params?.protocolVersion === 'string' ? request.params.protocolVersion : ''
    const granted = grantedTools(caller)
    const grantsLine = granted.length
      ? `\nExtra rights approved for this person: ${granted.map((g) => `${g.name} in ${g.keys.join(', ')}`).join('; ')}. Use them only in those projects, and agree each change with your human first.`
      : ''
    return success(id, {
      protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      instructions: `${MEMBER_INSTRUCTIONS}${grantsLine}\nYou are acting as ${caller.fullName || caller.email} (${caller.email}).`,
    })
  }
  if (method === 'ping') return success(id, {})
  if (method === 'tools/list') {
    return success(id, { tools: [...MEMBER_TOOL_SCHEMAS, ...grantedTools(caller).map((g) => GRANTED_TOOL_SCHEMAS[g.name])] })
  }

  if (method === 'tools/call') {
    const name = request.params?.name
    const args = (request.params?.arguments ?? {}) as Record<string, unknown>
    const handler = typeof name === 'string'
      ? (MEMBER_TOOL_HANDLERS[name] ?? GRANTED_HANDLERS[name as keyof typeof GRANTED_HANDLERS]?.handler)
      : undefined
    if (!handler) {
      return failure(id, -32602, `Unknown tool "${String(name)}". This is personal access: reading, comments, and — only where a super admin approved it — creating tasks and changing status.`)
    }
    try {
      const result = await handler(admin, caller, args)
      const content = (result as FileContent)?.kind === 'file'
        ? fileToContent(result as FileContent)
        : [{ type: 'text', text: JSON.stringify(result) }]
      return success(id, { content, isError: false })
    } catch (err) {
      if (err instanceof ToolError) return success(id, { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true })
      console.error(`[mcp-member] uncaught error in "${name}"`, err)
      return failure(id, -32603, 'Internal error')
    }
  }

  return failure(id, -32601, `Method not found: ${method}`)
}
