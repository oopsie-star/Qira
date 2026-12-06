// The employee tool set: read what the person can see in the app, and add
// comments as that person. Nothing here changes a task.
//
// Reads reuse the operator server's handlers (../mcp-server/tools) unchanged,
// behind a scope check: every project key and every task is checked against
// the caller's own memberships first, and anything that points outside them
// (links to tasks of other projects) is taken out of the answer. A task or
// project outside the caller's reach answers exactly like one that does not
// exist.
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.8'

import { signTicket, TICKET_TTL_SECONDS } from '../files/ticket.ts'
import { displayFilename, projectIdFromPath } from '../mcp-server/tools/attachmentPaths.ts'
import { ToolError } from '../mcp-server/tools/errors.ts'
import { getProject } from '../mcp-server/tools/getProject.ts'
import { getProjectMap } from '../mcp-server/tools/getProjectMap.ts'
import { getTask } from '../mcp-server/tools/getTask.ts'
import { listTasks } from '../mcp-server/tools/listTasks.ts'
import { resolveTaskByKeyOrId } from '../mcp-server/tools/resolvers.ts'
import { searchTasks } from '../mcp-server/tools/searchTasks.ts'
import { isHiddenTaskStatus } from '../mcp-server/tools/visibility.ts'
import type { Task } from '../mcp-server/types.ts'

import type { Caller, CallerProject } from './caller.ts'

export { ToolError }

export type MemberToolHandler = (admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) => Promise<unknown>

/** Inline file contents above this go through get_attachment_url instead. */
export const MAX_INLINE_BYTES = 10 * 1024 * 1024
const MAX_COMMENT_CHARS = 20000
/** A runaway agent must not flood people with notifications. */
const MAX_COMMENTS_PER_HOUR = 30
const SEARCH_LIMIT = 25

// ── scope ───────────────────────────────────────────────────────────────────

export function requireProject(caller: Caller, ref: unknown): CallerProject {
  const key = typeof ref === 'string' ? ref.trim() : ''
  if (!key) throw new ToolError('"project" is required.')
  const project = caller.projects.find((p) => p.key.toLowerCase() === key.toLowerCase())
  if (!project) throw new ToolError(`Project "${key}" not found among your projects. Call list_projects.`)
  return project
}

export async function requireTask(admin: SupabaseClient, caller: Caller, ref: unknown): Promise<Task> {
  const value = typeof ref === 'string' ? ref.trim() : ''
  if (!value) throw new ToolError('"task" is required.')
  let task: Task
  try {
    task = await resolveTaskByKeyOrId(admin, value)
  } catch {
    throw new ToolError(`Task "${value}" not found.`)
  }
  if (!caller.projects.some((p) => p.id === task.project_id)) throw new ToolError(`Task "${value}" not found.`)
  return task
}

/** Drops every reference to a task outside the caller's projects from a get_task answer. */
async function scrubForeignTaskRefs(admin: SupabaseClient, caller: Caller, result: Record<string, unknown>) {
  type Ref = { key: string }
  const asArray = (v: unknown) => (Array.isArray(v) ? (v as Ref[]) : [])
  const keys = new Set<string>()
  for (const field of ['links', 'supersedes', 'supersede_history']) for (const r of asArray(result[field])) keys.add(r.key)
  const supersededBy = result.superseded_by as Ref | null | undefined
  if (supersededBy?.key) keys.add(supersededBy.key)
  if (!keys.size) return result

  const { data, error } = await admin.from('tasks').select('key, project_id').in('key', [...keys])
  if (error) throw new ToolError(`Failed to check linked tasks: ${error.message}`)
  const allowedProjects = new Set(caller.projects.map((p) => p.id))
  const visible = new Set((data ?? []).filter((t) => allowedProjects.has(t.project_id as string)).map((t) => t.key as string))

  const out = { ...result }
  for (const field of ['links', 'supersedes', 'supersede_history']) {
    if (Array.isArray(out[field])) out[field] = asArray(out[field]).filter((r) => visible.has(r.key))
  }
  if (supersededBy?.key && !visible.has(supersededBy.key)) out.superseded_by = null
  return out
}

// ── reads ───────────────────────────────────────────────────────────────────

async function listProjects(admin: SupabaseClient, caller: Caller) {
  if (!caller.projects.length) return { projects: [], note: 'You are not a member of any project yet.' }
  const { data, error } = await admin
    .from('projects')
    .select('id, key, name, description')
    .in('id', caller.projects.map((p) => p.id))
  if (error) throw new ToolError(`Failed to load projects: ${error.message}`)
  const byId = new Map((data ?? []).map((p) => [p.id as string, p]))
  return {
    projects: caller.projects.map((p) => ({ key: p.key, name: p.name, description: byId.get(p.id)?.description ?? null })),
  }
}

async function memberGetProject(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) {
  const project = requireProject(caller, args.project)
  return getProject(admin, { project: project.key })
}

async function memberListTasks(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) {
  const project = requireProject(caller, args.project)
  return listTasks(admin, {
    project: project.key,
    status: typeof args.status === 'string' ? args.status : undefined,
    assignee_email: typeof args.assignee_email === 'string' ? args.assignee_email : undefined,
    include_archived: args.include_archived === true,
  })
}

const MATCH_RANK: Record<string, number> = { key: 0, title: 1, description: 2 }

async function memberSearchTasks(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) {
  const query = typeof args.query === 'string' ? args.query : ''
  const includeArchived = args.include_archived === true
  if (args.project !== undefined && args.project !== null && args.project !== '') {
    const project = requireProject(caller, args.project)
    return searchTasks(admin, { query, project: project.key, include_archived: includeArchived })
  }
  if (!query.trim()) throw new ToolError('"query" is required.')
  // Across every project of the caller — never the whole database.
  const perProject = await Promise.all(
    caller.projects.map((p) => searchTasks(admin, { query, project: p.key, include_archived: includeArchived })),
  )
  const merged = perProject
    .flatMap((r) => r.tasks)
    .map((t, i) => ({ t, i }))
    .sort((a, b) => (MATCH_RANK[a.t.matched_in] ?? 9) - (MATCH_RANK[b.t.matched_in] ?? 9) || a.i - b.i)
    .map(({ t }) => t)
  return { tasks: merged.slice(0, SEARCH_LIMIT) }
}

async function memberGetTask(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) {
  const task = await requireTask(admin, caller, args.task)
  const result = await getTask(admin, {
    task: task.id,
    include: args.include,
    include_archived: args.include_archived === true,
    history_limit: args.history_limit,
    history_cursor: args.history_cursor,
  }) as Record<string, unknown>
  // The operator server's hint points at tools this server does not have.
  const workStarted = result.work_started as Record<string, unknown> | null | undefined
  if (workStarted) result.work_started = { ...workStarted, note: undefined }
  return scrubForeignTaskRefs(admin, caller, result)
}

async function memberGetProjectMap(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) {
  const project = requireProject(caller, args.project)
  return getProjectMap(admin, { project: project.key, discipline: typeof args.discipline === 'string' ? args.discipline : undefined })
}

// ── files ───────────────────────────────────────────────────────────────────

interface Gate {
  ok: boolean
  bucket?: 'attachments' | 'task-attachments'
  name?: string | null
  mime_type?: string | null
  size_bytes?: number | null
}

function requirePath(args: Record<string, unknown>): string {
  const path = typeof args.path === 'string' ? args.path.trim() : ''
  if (!path) throw new ToolError('"path" is required.')
  if (!projectIdFromPath(path)) throw new ToolError(`"${path}" doesn't look like an attachment path — take it from get_task's attachments.`)
  return path
}

const notAvailable = (path: string) =>
  new ToolError(`"${path}" is not available: it is not attached to anything live in your projects (archived files are opened from the app).`)

/**
 * The same decision the app gets from the file gateway: public.file_gate,
 * channel "app", as this person — member of the file's project, file live.
 * Logged in file_access_log with the agent marked.
 */
async function gate(admin: SupabaseClient, caller: Caller, path: string, agent: unknown): Promise<Gate> {
  const { data, error } = await admin.rpc('file_gate', {
    p_path: path,
    p_channel: 'app',
    p_purpose: 'view',
    p_actor: caller.profileId,
    p_agent: `member-mcp${typeof agent === 'string' && agent.trim() ? `:${agent.trim().slice(0, 40)}` : ''}`,
    p_share_token: null,
    p_range: null,
    p_ip: null,
    p_user_agent: `mcp-member (${caller.tokenLabel})`.slice(0, 300),
  })
  if (error) throw new ToolError(`Failed to check access to the attachment: ${error.message}`)
  return (data ?? { ok: false }) as Gate
}

export interface FileContent {
  kind: 'file'
  path: string
  name: string
  mime_type: string | null
  size_bytes: number
  content_base64: string
}

async function memberReadAttachment(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>): Promise<FileContent> {
  const path = requirePath(args)
  const g = await gate(admin, caller, path, args.agent_name)
  if (!g.ok || !g.bucket) throw notAvailable(path)
  const tooBig = (size: number) =>
    new ToolError(`The file is ${Math.round(size / 1024 / 1024)}MB — over the ${MAX_INLINE_BYTES / 1024 / 1024}MB limit for reading inline. Use get_attachment_url and download it instead.`)
  if (typeof g.size_bytes === 'number' && g.size_bytes > MAX_INLINE_BYTES) throw tooBig(g.size_bytes)

  const { data: blob, error } = await admin.storage.from(g.bucket).download(path)
  if (error || !blob) throw new ToolError(`Failed to download attachment: ${error?.message ?? 'no data'}`)
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (bytes.length > MAX_INLINE_BYTES) throw tooBig(bytes.length)

  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return {
    kind: 'file',
    path,
    name: displayFilename(path, g.name),
    mime_type: g.mime_type ?? (blob.type || null),
    size_bytes: bytes.length,
    content_base64: btoa(binary),
  }
}

/**
 * A personal download link for one file, good for an hour — for files the
 * agent needs on disk (curl/wget), or too big to read inline. The same ticket
 * the app puts in <img src>: bound to this person and this file, and checked
 * again at every request, so it stops working the moment the file is archived
 * or the person leaves the project.
 */
async function memberGetAttachmentUrl(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) {
  const path = requirePath(args)
  const secret = Deno.env.get('FILES_TICKET_SECRET')?.trim() ?? ''
  const supabaseUrl = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '')
  if (!secret || !supabaseUrl) throw new ToolError('File links are not configured on this server.')

  const g = await gate(admin, caller, path, args.agent_name)
  if (!g.ok) throw notAvailable(path)

  const expires = Math.floor(Date.now() / 1000) + TICKET_TTL_SECONDS
  const ticket = await signTicket(secret, { c: 'app', u: caller.profileId, p: path, pu: 'view', e: expires })
  const name = displayFilename(path, g.name)
  const url = `${supabaseUrl}/functions/v1/files/t/${ticket}`
  return {
    path,
    name,
    mime_type: g.mime_type ?? null,
    size_bytes: g.size_bytes ?? null,
    url,
    expires_at: new Date(expires * 1000).toISOString(),
    download_hint: `curl -L -o "${name.replace(/"/g, '')}" "${url}"`,
  }
}

// ── the one write: a comment, as this person ────────────────────────────────

function mentionLabel(m: { full_name: string | null; email: string }): string {
  return (m.full_name || m.email || '').trim()
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Same rule as the app (src/lib/mentions.ts): "@<full name or email>", longest names first. */
export function mentionedIdsInBody(body: string, members: { id: string; full_name: string | null; email: string }[]): string[] {
  const names = members.map(mentionLabel).filter(Boolean).sort((a, b) => b.length - a.length).map(escapeRegex)
  if (!names.length) return []
  const regex = new RegExp(`@(${names.join('|')})(?!\\w)`, 'g')
  const idByName = new Map(members.map((m) => [mentionLabel(m), m.id]))
  const ids = new Set<string>()
  for (const match of body.matchAll(regex)) {
    const id = idByName.get(match[1])
    if (id) ids.add(id)
  }
  return [...ids]
}

async function sendNotification(payload: Record<string, unknown>) {
  const supabaseUrl = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  if (!supabaseUrl || !serviceKey) return
  try {
    await fetch(`${supabaseUrl}/functions/v1/send-task-notification`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch (error) {
    console.error('[mcp-member] notification failed', error)
  }
}

async function memberAddComment(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) {
  const task = await requireTask(admin, caller, args.task)
  if (isHiddenTaskStatus(task.status)) throw new ToolError(`${task.key} is archived — comments go on live tasks.`)

  let body = typeof args.body === 'string' ? args.body.trim() : ''
  if (!body) throw new ToolError('"body" is required.')
  if (body.length > MAX_COMMENT_CHARS) throw new ToolError(`"body" is over ${MAX_COMMENT_CHARS} characters — shorten it, or attach details elsewhere and link them.`)

  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const { count: recent, error: recentError } = await admin
    .from('agent_audit_log')
    .select('id', { count: 'exact', head: true })
    .eq('agent_profile_id', caller.profileId)
    .eq('action_type', 'member_add_comment')
    .gte('created_at', since)
  if (recentError) throw new ToolError(`Failed to check the comment rate: ${recentError.message}`)
  if ((recent ?? 0) >= MAX_COMMENTS_PER_HOUR) {
    throw new ToolError(`You have added ${MAX_COMMENTS_PER_HOUR} comments through MCP in the last hour — the limit. Wait, or post from the app.`)
  }

  const { data: memberRows, error: membersError } = await admin
    .from('project_members')
    .select('profile_id, profiles(id, email, full_name)')
    .eq('project_id', task.project_id)
  if (membersError) throw new ToolError(`Failed to load project members: ${membersError.message}`)
  const members = (memberRows ?? [])
    .map((r) => r.profiles as unknown as { id: string; email: string; full_name: string | null } | null)
    .filter((p): p is { id: string; email: string; full_name: string | null } => Boolean(p?.id))

  // mention_emails: whom it concerns. Each must be on the project; a name not
  // yet in the text is put in front, so the app shows and notifies it.
  const requested = Array.isArray(args.mention_emails)
    ? [...new Set(args.mention_emails.filter((e): e is string => typeof e === 'string').map((e) => e.trim().toLowerCase()).filter(Boolean))]
    : []
  const unknown = requested.filter((e) => !members.some((m) => m.email.toLowerCase() === e))
  if (unknown.length) throw new ToolError(`Not members of this project: ${unknown.join(', ')}. get_project lists who is.`)
  const explicit = requested.map((e) => members.find((m) => m.email.toLowerCase() === e)!)
  const missingInText = explicit.filter((m) => !mentionedIdsInBody(body, [m]).length)
  if (missingInText.length) body = `${missingInText.map((m) => `@${mentionLabel(m)}`).join(' ')}\n${body}`

  const { data: comment, error } = await admin
    .from('task_comments')
    .insert({ project_id: task.project_id, task_id: task.id, author_id: caller.profileId, body })
    .select('id, created_at')
    .single()
  if (error || !comment) throw new ToolError(`Failed to add comment: ${error?.message ?? 'no row'}`)

  const { error: activityError } = await admin.from('task_activities').insert({
    project_id: task.project_id,
    task_id: task.id,
    actor_id: caller.profileId,
    activity_type: 'comment_added',
    message: `Comment added: ${body.slice(0, 120)}`,
  })
  if (activityError) console.error('[mcp-member] comment_added activity failed', activityError.message)

  // Notifications, as the app sends them for a comment: the mentioned people
  // ("mentioned you"), then the task's author, assignees and earlier
  // commenters ("commented on"), and the project-wide Telegram broadcast.
  const mentioned = mentionedIdsInBody(body, members).filter((id) => id !== caller.profileId)
  const { data: threadRows } = await admin.from('task_comments').select('author_id').eq('task_id', task.id)
  const others = [...new Set([
    task.reporter_id,
    task.assignee_id,
    ...(task.assignee_ids ?? []),
    ...(threadRows ?? []).map((r) => r.author_id as string),
  ])].filter((id): id is string => typeof id === 'string' && id !== caller.profileId && !mentioned.includes(id))

  const authorName = caller.fullName || caller.email
  const preview = `${task.key}: ${body.slice(0, 140)}`
  const notificationRows = [
    ...mentioned.map((id) => ({ profile_id: id, title: `${authorName} mentioned you` })),
    ...others.map((id) => ({ profile_id: id, title: `${authorName} commented on ${task.key}` })),
  ].map((r) => ({ ...r, project_id: task.project_id, task_id: task.id, notification_type: 'comment', body: preview }))
  if (notificationRows.length) {
    const { error: notifyError } = await admin.from('notifications').insert(notificationRows)
    if (notifyError) console.error('[mcp-member] in-app notifications failed', notifyError.message)
  }
  if (mentioned.length) {
    await sendNotification({
      recipient_ids: mentioned, telegram_recipient_ids: [], project_id: task.project_id, task_id: task.id,
      subject: `${authorName} mentioned you`, body_text: preview,
    })
  }
  const broadcast = members.map((m) => m.id).filter((id) => id !== caller.profileId)
  if (others.length || broadcast.length) {
    await sendNotification({
      recipient_ids: others, telegram_recipient_ids: broadcast, project_id: task.project_id, task_id: task.id,
      subject: `${authorName} commented on ${task.key}`, body_text: preview,
    })
  }

  const result = { id: comment.id, task_key: task.key, created_at: comment.created_at, author_email: caller.email, mentioned_count: mentioned.length }
  const { error: auditError } = await admin.from('agent_audit_log').insert({
    agent_type: 'mcp',
    // No agent_name: that column drives the operator agents' cross-agent
    // gate, which a person's own comment must not trip.
    agent_profile_id: caller.profileId,
    project_id: task.project_id,
    task_id: task.id,
    action_type: 'member_add_comment',
    payload: { task: task.key, body, mention_emails: requested, token_label: caller.tokenLabel },
    result,
  })
  if (auditError) console.error('[mcp-member] agent_audit_log failed', auditError.message)

  return result
}

export const MEMBER_TOOL_HANDLERS: Record<string, MemberToolHandler> = {
  list_projects: (admin, caller) => listProjects(admin, caller),
  get_project: memberGetProject,
  list_tasks: memberListTasks,
  search_tasks: memberSearchTasks,
  get_task: memberGetTask,
  get_project_map: memberGetProjectMap,
  read_attachment: memberReadAttachment,
  get_attachment_url: memberGetAttachmentUrl,
  add_comment: memberAddComment,
}
