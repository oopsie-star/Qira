// Who gets which message for one outbox event. Pure: everything it needs is
// passed in (see index.ts for the loading), so the rules are unit-tested in
// plan.test.ts without a database.
//
// Rules (agreed 2026-12-12):
//   • only what concerns the person — no project-wide broadcast;
//   • a task assigned to someone reaches them ("Вам назначена задача");
//   • the author and assignees hear about status, assignees, title,
//     description and new attachments;
//   • every comment by a non-super-admin reaches the super admins, with the
//     project and the task;
//   • the author of a comment hears when someone replies to it;
//   • one message per person per event — the most specific one wins.

export type Person = {
  id: string
  full_name: string | null
  email: string
  role?: string | null
  /** An AI agent's profile (profiles.is_agent): shown with 🤖, never in the super-admin feed. */
  is_agent?: boolean | null
}

export type TaskInfo = {
  id: string
  key: string
  title: string
  project_id: string
  reporter_id: string | null
  assignee_id: string | null
  assignee_ids: string[] | null
}

export type ProjectInfo = { id: string; key: string; name: string }

export type CommentInfo = {
  id: string
  author_id: string
  body: string
  comment_type: string
  reply_to_comment_id: string | null
  archived_at: string | null
}

export type MessageKind =
  | 'assigned'
  | 'unassigned'
  | 'task_changed'
  | 'reply'
  | 'mention'
  | 'admin_comment'
  | 'comment'

export type Message = {
  profileId: string
  kind: MessageKind
  /** One line: in-app title, email subject, bold first line in Telegram. */
  subject: string
  /** Plain text, may span lines. */
  body: string
}

export type Plan = { messages: Message[]; skipReason?: string }

export const STATUS_LABELS: Record<string, string> = {
  todo: 'К выполнению',
  in_progress: 'В работе',
  done: 'Готово',
  cancelled: 'Отменено',
  archived: 'В архиве',
  deleted: 'Удалено',
}

const KIND_PRIORITY: MessageKind[] = ['reply', 'mention', 'assigned', 'unassigned', 'admin_comment', 'comment', 'task_changed']

export function personName(p: Person | null | undefined, fallback = 'Кто-то'): string {
  const name = (p?.full_name || p?.email || '').trim() || fallback
  return p?.is_agent ? `🤖 ${name} (ИИ-агент)` : name
}

export function truncate(text: string, limit: number): string {
  const clean = text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean
}

function oneLine(text: string, limit: number): string {
  return truncate(text.replace(/\s+/g, ' '), limit)
}

function statusLabel(status: string | null | undefined): string {
  return STATUS_LABELS[status ?? ''] ?? String(status ?? '—')
}

export function assigneesOf(task: Pick<TaskInfo, 'assignee_id' | 'assignee_ids'>): string[] {
  if (task.assignee_ids?.length) return [...new Set(task.assignee_ids)]
  return task.assignee_id ? [task.assignee_id] : []
}

// ── Mentions: same rule as the app (src/lib/mentions.ts) ────────────────────
function mentionLabel(m: Pick<Person, 'full_name' | 'email'>): string {
  return (m.full_name || m.email || '').trim()
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function mentionedIds(body: string, members: Person[]): string[] {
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

// ── Description: what was added / removed ────────────────────────────────
export function describeTextChange(before: string, after: string): string {
  if (before === after) return ''
  let start = 0
  const max = Math.min(before.length, after.length)
  while (start < max && before[start] === after[start]) start += 1
  let endB = before.length
  let endA = after.length
  while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) { endB -= 1; endA -= 1 }
  const removed = before.slice(start, endB).trim()
  const inserted = after.slice(start, endA).trim()
  if (!before.trim()) return `Описание добавлено: «${truncate(after, 300)}»`
  if (!after.trim()) return 'Описание очищено'
  if (inserted && !removed) return `Описание дополнено: «${truncate(inserted, 300)}»`
  if (removed && !inserted) return `Из описания удалено: «${truncate(removed, 200)}»`
  return `Описание изменено: «${truncate(inserted || after, 300)}»`
}

// ── Task events ──────────────────────────────────────────────────────────
type TaskContext = {
  task: TaskInfo
  project: ProjectInfo
  actor: Person | null
  /** Current members of the project; only they (and super admins) are told anything. */
  members: Person[]
  superAdmins: Person[]
  people: Map<string, Person>
}

function allowedRecipients(ctx: Pick<TaskContext, 'members' | 'superAdmins'>): Set<string> {
  return new Set([...ctx.members.map((m) => m.id), ...ctx.superAdmins.map((m) => m.id)])
}

function taskLine(ctx: Pick<TaskContext, 'task' | 'project'>): string {
  return `${ctx.task.key} · ${oneLine(ctx.task.title, 160)}\nПроект: ${ctx.project.name}`
}

export function planTaskCreated(ctx: TaskContext, actorId: string | null): Plan {
  const allowed = allowedRecipients(ctx)
  const who = personName(ctx.actor, 'Система')
  const messages = assigneesOf(ctx.task)
    .filter((id) => id !== actorId && allowed.has(id))
    .map((id): Message => ({
      profileId: id,
      kind: 'assigned',
      subject: `📌 Вам назначена задача ${ctx.task.key}`,
      body: `${taskLine(ctx)}\nНазначил(а): ${who}`,
    }))
  return messages.length ? { messages } : { messages, skipReason: 'no assignees to tell' }
}

export type TaskUpdatePayload = {
  status_before?: string
  status_after?: string
  assignees_before?: string[]
  assignees_after?: string[]
  title_before?: string
  title_after?: string
  description_before?: string
  description_after?: string
  attachments_added?: string[]
}

export function planTaskUpdated(
  ctx: TaskContext,
  actorId: string | null,
  payload: TaskUpdatePayload,
  opts: { attachmentNames?: Map<string, string>; statusCoveredByComment?: boolean } = {},
): Plan {
  const allowed = allowedRecipients(ctx)
  const who = personName(ctx.actor, 'Система')
  const name = (id: string) => personName(ctx.people.get(id), 'участник')

  const lines: string[] = []
  const statusChanged = payload.status_before !== undefined && payload.status_before !== payload.status_after
  if (statusChanged && !opts.statusCoveredByComment) {
    lines.push(`Статус: ${statusLabel(payload.status_before)} → ${statusLabel(payload.status_after)}`)
  }

  const before = new Set(payload.assignees_before ?? [])
  const after = new Set(payload.assignees_after ?? [])
  const added = payload.assignees_after ? [...after].filter((id) => !before.has(id)) : []
  const removed = payload.assignees_before ? [...before].filter((id) => !after.has(id)) : []
  const assigneeLine = [
    added.length ? `назначены ${added.map(name).join(', ')}` : '',
    removed.length ? `сняты ${removed.map(name).join(', ')}` : '',
  ].filter(Boolean).join('; ')

  if (payload.title_before !== undefined && payload.title_before !== payload.title_after) {
    lines.push(`Название: «${oneLine(payload.title_before ?? '', 120)}» → «${oneLine(payload.title_after ?? '', 120)}»`)
  }
  if (payload.description_before !== undefined) {
    const change = describeTextChange(payload.description_before ?? '', payload.description_after ?? '')
    if (change) lines.push(change)
  }
  const files = payload.attachments_added ?? []
  if (files.length) {
    const names = files.map((p) => opts.attachmentNames?.get(p) ?? fileName(p))
    lines.push(`${files.length > 1 ? `Добавлены файлы (${files.length})` : 'Добавлен файл'}: ${names.slice(0, 5).join(', ')}${names.length > 5 ? '…' : ''}`)
  }

  const messages: Message[] = []
  const told = new Set<string>()
  const tell = (m: Message) => {
    if (told.has(m.profileId) || m.profileId === actorId || !allowed.has(m.profileId)) return
    told.add(m.profileId)
    messages.push(m)
  }

  for (const id of added) {
    tell({
      profileId: id,
      kind: 'assigned',
      subject: `📌 Вам назначена задача ${ctx.task.key}`,
      body: [taskLine(ctx), `Назначил(а): ${who}`, ...(lines.length ? ['', ...lines] : [])].join('\n'),
    })
  }
  for (const id of removed) {
    tell({
      profileId: id,
      kind: 'unassigned',
      subject: `Вас сняли с задачи ${ctx.task.key}`,
      body: `${taskLine(ctx)}\nКто: ${who}`,
    })
  }

  const changeLines = assigneeLine ? [...lines, `Исполнители: ${assigneeLine}`] : lines
  if (changeLines.length) {
    const concerned = [ctx.task.reporter_id, ...assigneesOf(ctx.task)].filter((id): id is string => Boolean(id))
    for (const id of concerned) {
      tell({
        profileId: id,
        kind: 'task_changed',
        subject: `✏️ Изменения в задаче ${ctx.task.key}`,
        body: [taskLine(ctx), `Кто: ${who}`, '', ...changeLines].join('\n'),
      })
    }
  }

  return messages.length ? { messages } : { messages, skipReason: 'nothing to tell anyone' }
}

export function fileName(path: string): string {
  return (path.split('/').pop() ?? path).replace(/^\d{13}-/, '')
}

// ── Comments ─────────────────────────────────────────────────────────────
export type CommentContext = TaskContext & {
  comment: CommentInfo
  replyTo: Pick<CommentInfo, 'id' | 'author_id' | 'body'> | null
  /** Authors of earlier comments on the task. */
  threadAuthorIds: string[]
  /** Profiles whose comments never go to the super-admin feed (the operator's MCP agent). */
  agentIds: Set<string>
}

const COMMENT_TYPE_LABELS: Record<string, string> = {
  take_in_work: 'берёт задачу в работу',
  return_to_todo: 'возвращает задачу в «К выполнению»',
}

export function planCommentCreated(ctx: CommentContext): Plan {
  const { comment, task } = ctx
  if (comment.archived_at) return { messages: [], skipReason: 'comment already archived' }

  const allowed = allowedRecipients(ctx)
  const authorId = comment.author_id
  const author = ctx.people.get(authorId) ?? ctx.actor
  const who = personName(author)
  const text = truncate(comment.body, 700)
  const typeLabel = COMMENT_TYPE_LABELS[comment.comment_type]
  const said = typeLabel ? `${who} ${typeLabel}:\n${text}` : `${who}:\n${text}`

  const candidates: Message[] = []

  if (ctx.replyTo && ctx.replyTo.author_id !== authorId) {
    candidates.push({
      profileId: ctx.replyTo.author_id,
      kind: 'reply',
      subject: `↩️ ${who} отвечает на ваш комментарий · ${task.key}`,
      body: `${taskLine(ctx)}\n\nВаш комментарий: «${truncate(ctx.replyTo.body, 200)}»\n\nОтвет:\n${text}`,
    })
  }

  for (const id of mentionedIds(comment.body, ctx.members)) {
    candidates.push({
      profileId: id,
      kind: 'mention',
      subject: `💬 ${who} упоминает вас · ${task.key}`,
      body: `${taskLine(ctx)}\n\n${text}`,
    })
  }

  const authorIsAdmin = (author?.role ?? ctx.people.get(authorId)?.role) === 'admin'
  if (!authorIsAdmin && !ctx.agentIds.has(authorId) && !author?.is_agent) {
    for (const admin of ctx.superAdmins) {
      candidates.push({
        profileId: admin.id,
        kind: 'admin_comment',
        subject: `🛎 Комментарий участника · ${ctx.project.name} · ${task.key}`,
        body: `${taskLine(ctx)}\n\n${said}`,
      })
    }
  }

  const thread = [task.reporter_id, ...assigneesOf(task), ...ctx.threadAuthorIds].filter((id): id is string => Boolean(id))
  for (const id of thread) {
    candidates.push({
      profileId: id,
      kind: 'comment',
      subject: `💬 Новый комментарий · ${task.key}`,
      body: `${taskLine(ctx)}\n\n${said}`,
    })
  }

  const best = new Map<string, Message>()
  for (const m of candidates) {
    if (m.profileId === authorId || !allowed.has(m.profileId)) continue
    const current = best.get(m.profileId)
    if (!current || KIND_PRIORITY.indexOf(m.kind) < KIND_PRIORITY.indexOf(current.kind)) best.set(m.profileId, m)
  }
  const messages = [...best.values()]
  return messages.length ? { messages } : { messages, skipReason: 'nobody else to tell' }
}

// ── Rendering ────────────────────────────────────────────────────────────
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function telegramText(m: Message, link: string): string {
  const text = `<b>${escapeHtml(m.subject)}</b>\n${escapeHtml(m.body)}\n\n<a href="${escapeHtml(link)}">Открыть в Qira</a>`
  // Telegram's limit is 4096 characters; bodies are already truncated, this is the backstop.
  return text.length > 4000 ? `<b>${escapeHtml(m.subject)}</b>\n${escapeHtml(truncate(m.body, 3000))}\n\n<a href="${escapeHtml(link)}">Открыть в Qira</a>` : text
}

/** Email goes only for the messages addressed to one person specifically. */
export const EMAIL_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>(['assigned', 'reply', 'mention'])

export function notificationType(kind: MessageKind): string {
  if (kind === 'assigned') return 'assigned'
  if (kind === 'reply' || kind === 'mention' || kind === 'comment' || kind === 'admin_comment') return 'comment'
  return 'automation'
}
