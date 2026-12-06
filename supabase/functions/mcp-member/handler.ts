// JSON-RPC for the employee MCP server. Kept apart from mcp-server/rpc.ts on
// purpose: that one serves the operator's full tool set and must not change.
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.8'

import type { Caller } from './caller.ts'
import { MEMBER_INSTRUCTIONS, MEMBER_TOOL_SCHEMAS } from './schema.ts'
import { type FileContent, MEMBER_TOOL_HANDLERS, ToolError } from './tools.ts'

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
    return success(id, {
      protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      instructions: `${MEMBER_INSTRUCTIONS}\nYou are acting as ${caller.fullName || caller.email} (${caller.email}).`,
    })
  }
  if (method === 'ping') return success(id, {})
  if (method === 'tools/list') return success(id, { tools: MEMBER_TOOL_SCHEMAS })

  if (method === 'tools/call') {
    const name = request.params?.name
    const args = (request.params?.arguments ?? {}) as Record<string, unknown>
    if (typeof name !== 'string' || !(name in MEMBER_TOOL_HANDLERS)) {
      return failure(id, -32602, `Unknown tool "${String(name)}". This is personal read-and-comment access: tasks cannot be changed through it.`)
    }
    try {
      const result = await MEMBER_TOOL_HANDLERS[name](admin, caller, args)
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
