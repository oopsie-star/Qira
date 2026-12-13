// Delivers task notifications recorded in notification_outbox (see migration
// 20261212000000_server_notifications.sql): in-app rows, Telegram, email.
// Woken by the database (pg_net on insert, pg_cron every minute) with the
// shared NOTIFY_DISPATCH_SECRET; never called by browsers. verify_jwt is off
// in config.toml — this header is the only key.
//
// Every delivery is recorded in notification_deliveries, one row per person
// and channel. A retry (the event failed part-way) skips what already went
// out, so nobody gets the same Telegram message twice.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.8'

import {
  type CommentInfo,
  EMAIL_KINDS,
  type Message,
  notificationType,
  type Person,
  type Plan,
  planCommentCreated,
  planTaskCreated,
  planTaskUpdated,
  type ProjectInfo,
  type TaskInfo,
  type TaskUpdatePayload,
  telegramText,
} from './plan.ts'

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const dispatchSecret = Deno.env.get('NOTIFY_DISPATCH_SECRET')?.trim() ?? ''
const telegramBotToken = Deno.env.get('TELEGRAM_BOT_TOKEN')?.trim() ?? ''
const emailFrom = Deno.env.get('APPROVAL_EMAIL_FROM')?.trim() ?? ''
const resendApiKey = Deno.env.get('RESEND_API_KEY')?.trim() ?? ''
const agentEmail = Deno.env.get('MCP_AGENT_EMAIL')?.trim().toLowerCase() ?? ''
const appBaseUrl = (Deno.env.get('APP_BASE_URL') ?? 'https://oopsie-star.github.io/Qira/').replace(/\/$/, '')

const MAX_ATTEMPTS = 6
const BATCH = 25
const TIME_BUDGET_MS = 45_000

type OutboxRow = {
  id: string
  event_type: 'task_created' | 'task_updated' | 'comment_created'
  project_id: string
  task_id: string | null
  comment_id: string | null
  actor_id: string | null
  payload: Record<string, unknown>
  attempts: number
  created_at: string
}

type Recipient = Person & { telegram_chat_id: number | null }

function json(status: number, payload: unknown) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

// ── Loading ──────────────────────────────────────────────────────────────
const PERSON_COLUMNS = 'id, full_name, email, role, is_agent, telegram_chat_id'

async function loadPeople(admin: SupabaseClient, ids: string[]): Promise<Map<string, Recipient>> {
  const unique = [...new Set(ids.filter(Boolean))]
  if (!unique.length) return new Map()
  const { data, error } = await admin.from('profiles').select(PERSON_COLUMNS).in('id', unique)
  if (error) throw new Error(`profiles: ${error.message}`)
  return new Map((data ?? []).map((p) => [p.id as string, p as Recipient]))
}

async function loadBase(admin: SupabaseClient, row: OutboxRow) {
  if (!row.task_id) return null
  const { data: task, error } = await admin
    .from('tasks')
    .select('id, key, title, project_id, reporter_id, assignee_id, assignee_ids')
    .eq('id', row.task_id)
    .maybeSingle()
  if (error) throw new Error(`tasks: ${error.message}`)
  if (!task) return null

  const [{ data: project, error: projectError }, { data: memberRows, error: membersError }, { data: adminRows, error: adminsError }] = await Promise.all([
    admin.from('projects').select('id, key, name').eq('id', task.project_id).maybeSingle(),
    admin.from('project_members').select(`profile:profiles!inner(${PERSON_COLUMNS})`).eq('project_id', task.project_id),
    admin.from('profiles').select(PERSON_COLUMNS).eq('role', 'admin'),
  ])
  if (projectError) throw new Error(`projects: ${projectError.message}`)
  if (membersError) throw new Error(`project_members: ${membersError.message}`)
  if (adminsError) throw new Error(`super admins: ${adminsError.message}`)
  if (!project) return null

  const members = (memberRows ?? [])
    .map((r) => (r as unknown as { profile: Recipient | null }).profile)
    .filter((p): p is Recipient => Boolean(p?.id))
  const superAdmins = (adminRows ?? []) as Recipient[]
  const people = new Map<string, Recipient>()
  for (const p of [...members, ...superAdmins]) people.set(p.id, p)

  return { task: task as TaskInfo, project: project as ProjectInfo, members, superAdmins, people }
}

async function planFor(admin: SupabaseClient, row: OutboxRow): Promise<{ plan: Plan; people: Map<string, Recipient>; link: string } | null> {
  const base = await loadBase(admin, row)
  if (!base) return null

  const extraIds: string[] = []
  if (row.actor_id) extraIds.push(row.actor_id)
  const projectBase = `${appBaseUrl}/projects/${encodeURIComponent(base.project.key)}`
  const link = `${projectBase}/backlog?task=${base.task.id}`

  if (row.event_type === 'task_created') {
    const more = await loadPeople(admin, extraIds.filter((id) => !base.people.has(id)))
    for (const [id, p] of more) base.people.set(id, p)
    const actor = row.actor_id ? base.people.get(row.actor_id) ?? null : null
    return { plan: planTaskCreated({ ...base, actor }, row.actor_id), people: base.people, link }
  }

  if (row.event_type === 'task_updated') {
    const payload = row.payload as TaskUpdatePayload
    extraIds.push(...(payload.assignees_before ?? []), ...(payload.assignees_after ?? []))
    const more = await loadPeople(admin, extraIds.filter((id) => !base.people.has(id)))
    for (const [id, p] of more) base.people.set(id, p)
    const actor = row.actor_id ? base.people.get(row.actor_id) ?? null : null

    // File names: the real name is in attachment_notes when it isn't ASCII.
    const attachmentNames = new Map<string, string>()
    if (payload.attachments_added?.length) {
      const { data: notes } = await admin
        .from('attachment_notes')
        .select('path, original_name')
        .eq('project_id', base.project.id)
        .in('path', payload.attachments_added)
      for (const n of notes ?? []) {
        if ((n as { original_name?: string | null }).original_name) attachmentNames.set(n.path as string, (n as { original_name: string }).original_name)
      }
    }

    // "Take into work" / "back to To do" write a comment that already tells
    // the same people about the status change, with the reason — don't
    // repeat the status line a minute later.
    let statusCoveredByComment = false
    if (payload.status_before !== undefined && row.actor_id) {
      const since = new Date(new Date(row.created_at).getTime() - 2 * 60_000).toISOString()
      const { data: workComments } = await admin
        .from('task_comments')
        .select('id')
        .eq('task_id', base.task.id)
        .eq('author_id', row.actor_id)
        .in('comment_type', ['take_in_work', 'return_to_todo'])
        .gte('created_at', since)
        .limit(1)
      statusCoveredByComment = Boolean(workComments?.length)
    }

    return {
      plan: planTaskUpdated({ ...base, actor }, row.actor_id, payload, { attachmentNames, statusCoveredByComment }),
      people: base.people,
      link,
    }
  }

  // comment_created
  if (!row.comment_id) return null
  const { data: comment, error: commentError } = await admin
    .from('task_comments')
    .select('id, author_id, body, comment_type, reply_to_comment_id, archived_at, created_at')
    .eq('id', row.comment_id)
    .maybeSingle()
  if (commentError) throw new Error(`task_comments: ${commentError.message}`)
  if (!comment) return null

  let replyTo: { id: string; author_id: string; body: string } | null = null
  if (comment.reply_to_comment_id) {
    const { data } = await admin
      .from('task_comments')
      .select('id, author_id, body')
      .eq('id', comment.reply_to_comment_id)
      .eq('task_id', base.task.id)
      .maybeSingle()
    replyTo = data ?? null
  }

  const { data: threadRows, error: threadError } = await admin
    .from('task_comments')
    .select('author_id')
    .eq('task_id', base.task.id)
    .lt('created_at', comment.created_at)
    .is('archived_at', null)
  if (threadError) throw new Error(`thread: ${threadError.message}`)
  const threadAuthorIds = [...new Set((threadRows ?? []).map((r) => r.author_id as string).filter(Boolean))]

  extraIds.push(comment.author_id as string)
  if (replyTo) extraIds.push(replyTo.author_id)
  const more = await loadPeople(admin, extraIds.filter((id) => !base.people.has(id)))
  for (const [id, p] of more) base.people.set(id, p)

  const agentIds = new Set<string>()
  if (agentEmail) for (const p of base.people.values()) if (p.email?.toLowerCase() === agentEmail) agentIds.add(p.id)

  const actor = base.people.get(comment.author_id as string) ?? null
  return {
    plan: planCommentCreated({ ...base, actor, comment: comment as CommentInfo, replyTo, threadAuthorIds, agentIds }),
    people: base.people,
    link,
  }
}

// ── Sending ──────────────────────────────────────────────────────────────
type Delivery = { profile_id: string; channel: 'app' | 'telegram' | 'email'; kind: string; status: 'sent' | 'failed' | 'skipped'; detail: string | null }

async function sendTelegram(chatId: number, text: string): Promise<{ ok: boolean; detail: string | null; retryable: boolean }> {
  try {
    const response = await fetch(`https://api.telegram.org/bot${telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    })
    if (response.ok) return { ok: true, detail: null, retryable: false }
    const body = await response.json().catch(() => ({})) as { description?: string }
    // 403: the person blocked the bot or deleted the chat — retrying won't help.
    const retryable = response.status === 429 || response.status >= 500
    return { ok: false, detail: `${response.status} ${body.description ?? ''}`.trim().slice(0, 300), retryable }
  } catch (error) {
    return { ok: false, detail: String(error).slice(0, 300), retryable: true }
  }
}

function emailHtml(name: string, m: Message, link: string) {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e2a35;">
      <p>${esc(name)},</p>
      <p><strong>${esc(m.subject)}</strong></p>
      <p style="white-space: pre-line;">${esc(m.body)}</p>
      <p><a href="${esc(link)}" style="display: inline-block; padding: 10px 16px; border-radius: 10px; background: #6B9E6B; color: #ffffff; text-decoration: none;">Открыть в Qira</a></p>
    </div>`
}

async function sendEmail(to: string, name: string, m: Message, link: string): Promise<{ ok: boolean; detail: string | null }> {
  const sandbox = emailFrom.toLowerCase().includes('@resend.dev')
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendApiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'qira-notify-dispatch/1.0' },
      body: JSON.stringify({
        from: emailFrom,
        to: [sandbox ? 'delivered@resend.dev' : to],
        subject: m.subject.replace(/^\p{Extended_Pictographic}\s*/u, ''),
        html: emailHtml(name, m, link),
        text: `${m.subject}\n\n${m.body}\n\nОткрыть в Qira: ${link}`,
      }),
    })
    return response.ok ? { ok: true, detail: sandbox ? 'sandbox sender' : null } : { ok: false, detail: `${response.status}` }
  } catch (error) {
    return { ok: false, detail: String(error).slice(0, 300) }
  }
}

async function deliver(admin: SupabaseClient, row: OutboxRow, plan: Plan, people: Map<string, Recipient>, link: string) {
  const { data: doneRows } = await admin
    .from('notification_deliveries')
    .select('profile_id, channel, status')
    .eq('outbox_id', row.id)
  const done = new Set((doneRows ?? []).filter((d) => d.status !== 'failed').map((d) => `${d.profile_id}:${d.channel}`))

  const deliveries: Delivery[] = []
  let retryable = false

  const appRows = plan.messages
    .filter((m) => !done.has(`${m.profileId}:app`))
    .map((m) => ({
      project_id: row.project_id,
      profile_id: m.profileId,
      task_id: row.task_id,
      notification_type: notificationType(m.kind),
      title: m.subject,
      body: m.body,
    }))
  if (appRows.length) {
    const { error } = await admin.from('notifications').insert(appRows)
    for (const r of appRows) {
      const m = plan.messages.find((x) => x.profileId === r.profile_id)!
      deliveries.push({ profile_id: r.profile_id, channel: 'app', kind: m.kind, status: error ? 'failed' : 'sent', detail: error?.message ?? null })
    }
    if (error) retryable = true
  }

  for (const m of plan.messages) {
    const person = people.get(m.profileId)

    if (!done.has(`${m.profileId}:telegram`)) {
      if (!telegramBotToken) {
        deliveries.push({ profile_id: m.profileId, channel: 'telegram', kind: m.kind, status: 'skipped', detail: 'bot not configured' })
      } else if (!person?.telegram_chat_id) {
        deliveries.push({ profile_id: m.profileId, channel: 'telegram', kind: m.kind, status: 'skipped', detail: 'telegram not linked' })
      } else {
        const result = await sendTelegram(person.telegram_chat_id, telegramText(m, link))
        if (!result.ok && result.retryable) retryable = true
        deliveries.push({ profile_id: m.profileId, channel: 'telegram', kind: m.kind, status: result.ok ? 'sent' : 'failed', detail: result.detail })
      }
    }

    if (EMAIL_KINDS.has(m.kind) && !done.has(`${m.profileId}:email`)) {
      if (!emailFrom || !resendApiKey) {
        deliveries.push({ profile_id: m.profileId, channel: 'email', kind: m.kind, status: 'skipped', detail: 'email not configured' })
      } else if (!person?.email) {
        deliveries.push({ profile_id: m.profileId, channel: 'email', kind: m.kind, status: 'skipped', detail: 'no email' })
      } else {
        const result = await sendEmail(person.email, (person.full_name || person.email).trim(), m, link)
        deliveries.push({ profile_id: m.profileId, channel: 'email', kind: m.kind, status: result.ok ? 'sent' : 'failed', detail: result.detail })
      }
    }
  }

  if (deliveries.length) {
    const { error } = await admin
      .from('notification_deliveries')
      .upsert(deliveries.map((d) => ({ outbox_id: row.id, ...d })), { onConflict: 'outbox_id,profile_id,channel' })
    if (error) console.error('[notify-dispatch] delivery log failed', error.message)
  }

  const failed = deliveries.filter((d) => d.status === 'failed')
  return { failed, retryable }
}

async function finish(admin: SupabaseClient, id: string, fields: Record<string, unknown>) {
  const { error } = await admin.from('notification_outbox').update({ locked_at: null, processed_at: new Date().toISOString(), ...fields }).eq('id', id)
  if (error) console.error('[notify-dispatch] could not close event', id, error.message)
}

async function processRow(admin: SupabaseClient, row: OutboxRow) {
  try {
    const planned = await planFor(admin, row)
    if (!planned) return finish(admin, row.id, { status: 'skipped', last_error: 'task or comment no longer exists' })
    if (!planned.plan.messages.length) return finish(admin, row.id, { status: 'skipped', last_error: planned.plan.skipReason ?? null })

    const { failed, retryable } = await deliver(admin, row, planned.plan, planned.people, planned.link)
    if (!failed.length) return finish(admin, row.id, { status: 'sent', last_error: null })

    const detail = failed.map((f) => `${f.channel}:${f.detail ?? ''}`).join(' | ').slice(0, 1000)
    if (retryable && row.attempts < MAX_ATTEMPTS) {
      const backoffMinutes = Math.min(30, 2 ** row.attempts)
      return finish(admin, row.id, { status: 'retry', last_error: detail, processed_at: null, deliver_after: new Date(Date.now() + backoffMinutes * 60_000).toISOString() })
    }
    return finish(admin, row.id, { status: 'partial', last_error: detail })
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).slice(0, 1000)
    console.error('[notify-dispatch] event failed', row.id, message)
    if (row.attempts < MAX_ATTEMPTS) {
      const backoffMinutes = Math.min(30, 2 ** row.attempts)
      return finish(admin, row.id, { status: 'retry', last_error: message, processed_at: null, deliver_after: new Date(Date.now() + backoffMinutes * 60_000).toISOString() })
    }
    return finish(admin, row.id, { status: 'failed', last_error: message })
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'POST only' })
  if (!supabaseUrl || !serviceKey || !dispatchSecret) return json(404, { error: 'not configured' })
  if (!timingSafeEqual(req.headers.get('x-qira-dispatch-secret') ?? '', dispatchSecret)) return json(401, { error: 'unauthorized' })

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const started = Date.now()
  let processed = 0

  while (Date.now() - started < TIME_BUDGET_MS) {
    const { data, error } = await admin.rpc('claim_notification_outbox', { p_limit: BATCH })
    if (error) return json(500, { error: error.message, processed })
    const rows = (data ?? []) as OutboxRow[]
    if (!rows.length) break
    for (const row of rows) {
      await processRow(admin, row)
      processed += 1
    }
    if (rows.length < BATCH) break
  }

  return json(200, { processed })
})
