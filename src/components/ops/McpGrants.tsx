import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { Check, LoaderCircle, Send, ShieldAlert, X } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { useI18n } from '@/lib/i18n'
import { formatDate } from '@/lib/format'
import { useAuthContext } from '@/auth/AuthContext'
import { useStore } from '@/store'

// Extra MCP write rights (member_mcp_grants, migration 20261207000000):
// an employee asks for "create tasks" / "change status" in one project with a
// reason; a super admin approves or declines each, and can revoke later.

type Scope = 'create_task' | 'change_status'
type GrantStatus = 'pending' | 'approved' | 'declined' | 'revoked' | 'withdrawn'

interface GrantRow {
  id: string
  profile_id: string
  project_id: string
  scope: Scope
  status: GrantStatus
  reason: string
  requested_at: string
  decided_at: string | null
  decision_note: string | null
  project: { key: string; name: string } | null
  requester?: { full_name: string | null; email: string } | null
}

const SELECT = 'id, profile_id, project_id, scope, status, reason, requested_at, decided_at, decision_note, project:projects!member_mcp_grants_project_id_fkey(key, name)'
const ADMIN_SELECT = `${SELECT}, requester:profiles!member_mcp_grants_profile_id_fkey(full_name, email)`

const COPY = {
  en: {
    title: 'Extra rights for your agent (on request)',
    hint: 'By default the agent only reads and comments. You can ask for more in one project; a super admin decides on each request individually.',
    project: 'Project',
    scopes: { create_task: 'Create tasks', change_status: 'Change task status' } as Record<Scope, string>,
    reason: 'Why you need it (at least 20 characters): what the agent will do, on which tasks',
    send: 'Send request',
    sent: 'Request sent. You will be notified of the decision.',
    already: 'Already requested or granted: {list}',
    mine: 'Your requests',
    status: { pending: 'waiting for decision', approved: 'approved', declined: 'declined', revoked: 'revoked', withdrawn: 'withdrawn' } as Record<GrantStatus, string>,
    withdraw: 'Withdraw',
    adminTitle: 'MCP write access requests',
    adminHint: 'Only super admins see this. Each approval lets that person\'s agent do this one thing in this one project, within their own rights in the app.',
    pending: 'Waiting for decision',
    noPending: 'No open requests.',
    active: 'Granted',
    noActive: 'Nothing granted.',
    note: 'Comment for the employee (optional)',
    approve: 'Approve',
    decline: 'Decline',
    revoke: 'Revoke',
    revokeConfirm: 'Revoke "{scope}" in {project} for {who}? Their agent loses it at once.',
    notifyNew: 'MCP access request: {who} · {project}',
    notifyDecided: 'Your MCP access request in {project}: {status}',
  },
  ru: {
    title: 'Дополнительные права агента (по запросу)',
    hint: 'По умолчанию агент только читает и комментирует. Больше можно запросить в одном проекте — каждый запрос супер-админ рассматривает индивидуально.',
    project: 'Проект',
    scopes: { create_task: 'Создание задач', change_status: 'Смена статуса задач' } as Record<Scope, string>,
    reason: 'Зачем нужно (не меньше 20 символов): что агент будет делать, с какими задачами',
    send: 'Отправить запрос',
    sent: 'Запрос отправлен. О решении придёт уведомление.',
    already: 'Уже запрошено или выдано: {list}',
    mine: 'Ваши запросы',
    status: { pending: 'ждёт решения', approved: 'одобрено', declined: 'отклонено', revoked: 'отозвано', withdrawn: 'отозвано вами' } as Record<GrantStatus, string>,
    withdraw: 'Отозвать',
    adminTitle: 'Запросы на запись через MCP',
    adminHint: 'Видят только супер-админы. Одобрение разрешает агенту этого человека одно действие в одном проекте — в пределах его собственных прав в приложении.',
    pending: 'Ждут решения',
    noPending: 'Открытых запросов нет.',
    active: 'Выдано',
    noActive: 'Ничего не выдано.',
    note: 'Комментарий для сотрудника (необязательно)',
    approve: 'Одобрить',
    decline: 'Отклонить',
    revoke: 'Отозвать',
    revokeConfirm: 'Отозвать «{scope}» в {project} у {who}? Агент потеряет право сразу.',
    notifyNew: 'Запрос прав MCP: {who} · {project}',
    notifyDecided: 'Ваш запрос прав MCP в {project}: {status}',
  },
}

function fill(text: string, vars: Record<string, string>) {
  return Object.entries(vars).reduce((out, [k, v]) => out.split(`{${k}}`).join(v), text)
}

function useCopy() {
  const { locale } = useI18n()
  return { c: COPY[locale === 'ru' ? 'ru' : 'en'], locale }
}

const STATUS_STYLE: Record<GrantStatus, string> = {
  pending: 'bg-amber-100 text-amber-800',
  approved: 'bg-emerald-100 text-emerald-800',
  declined: 'bg-rose-100 text-rose-700',
  revoked: 'bg-slate-100 text-slate-600',
  withdrawn: 'bg-slate-100 text-slate-600',
}

/** Notifications are best-effort: the request/decision itself is already saved. */
async function notify(payload: Record<string, unknown>) {
  try {
    await supabase.functions.invoke('send-task-notification', { body: { task_id: null, link_path: 'ops', ...payload } })
  } catch {
    // ignore
  }
}

// ── the employee's side ─────────────────────────────────────────────────────

export function McpGrantRequestForm() {
  const { c, locale } = useCopy()
  const { profile } = useAuthContext()
  const projects = useStore((state) => state.projects)
  const activeProjectId = useStore((state) => state.activeProjectId)
  const [projectId, setProjectId] = useState<string>(activeProjectId ?? '')
  const [scopes, setScopes] = useState<Scope[]>([])
  const [reason, setReason] = useState('')
  const [sending, setSending] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [rows, setRows] = useState<GrantRow[]>([])

  const load = useCallback(async () => {
    if (!profile) return
    const { data, error } = await supabase.from('member_mcp_grants').select(SELECT).eq('profile_id', profile.id).order('requested_at', { ascending: false })
    if (!error) setRows((data ?? []) as unknown as GrantRow[])
  }, [profile])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!projectId && activeProjectId) setProjectId(activeProjectId)
  }, [activeProjectId, projectId])

  const canSend = projectId && scopes.length > 0 && reason.trim().length >= 20 && !sending

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (!canSend) return
    setSending(true)
    setMessage(null)
    const { data, error } = await supabase.rpc('request_member_mcp_grant', { p_project: projectId, p_scopes: scopes, p_reason: reason.trim() })
    setSending(false)
    if (error) {
      setMessage({ ok: false, text: error.message })
      return
    }
    const out = data as { requested: Scope[]; already_open: Scope[] }
    if (out.requested.length) {
      const project = projects.find((p) => p.id === projectId)
      const who = profile?.full_name || profile?.email || ''
      await notify({
        recipient_group: 'super_admins',
        notification_type: 'system',
        project_id: projectId,
        subject: fill(COPY.ru.notifyNew, { who, project: project?.key ?? '' }),
        body_text: `${out.requested.map((s) => COPY.ru.scopes[s]).join(', ')}. ${reason.trim()}`.slice(0, 1900),
      })
    }
    setMessage({
      ok: true,
      text: out.requested.length
        ? c.sent + (out.already_open.length ? ` ${fill(c.already, { list: out.already_open.map((s) => c.scopes[s]).join(', ') })}` : '')
        : fill(c.already, { list: out.already_open.map((s) => c.scopes[s]).join(', ') }),
    })
    setScopes([])
    setReason('')
    void load()
  }

  async function handleWithdraw(row: GrantRow) {
    const { error } = await supabase.rpc('withdraw_member_mcp_grant', { p_id: row.id })
    if (error) setMessage({ ok: false, text: error.message })
    void load()
  }

  return (
    <div className="mt-5 rounded-2xl border border-slate-200 p-4">
      <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900"><ShieldAlert size={15} className="text-amber-600" />{c.title}</h3>
      <p className="mt-1 text-sm text-slate-500">{c.hint}</p>

      <form onSubmit={handleSubmit} className="mt-3 grid gap-3">
        <label className="grid gap-1 text-sm text-slate-600">
          {c.project}
          <select
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
            className="rounded-2xl border border-slate-200 px-4 py-2.5 text-sm outline-none focus:border-qira-pistachio"
          >
            {projects.map((p) => <option key={p.id} value={p.id}>{p.key} — {p.name}</option>)}
          </select>
        </label>
        <div className="flex flex-wrap gap-4">
          {(Object.keys(c.scopes) as Scope[]).map((scope) => (
            <label key={scope} className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={scopes.includes(scope)}
                onChange={(event) => setScopes((cur) => (event.target.checked ? [...cur, scope] : cur.filter((s) => s !== scope)))}
                className="h-4 w-4 rounded border-slate-300 text-qira-pistachio focus:ring-qira-pistachio"
              />
              {c.scopes[scope]}
            </label>
          ))}
        </div>
        <textarea
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          maxLength={2000}
          rows={3}
          placeholder={c.reason}
          className="rounded-2xl border border-slate-200 px-4 py-2.5 text-sm outline-none focus:border-qira-pistachio"
        />
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={!canSend}
            className="inline-flex items-center gap-2 rounded-2xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-700 disabled:opacity-40"
          >
            {sending ? <LoaderCircle size={16} className="animate-spin" /> : <Send size={16} />}
            {c.send}
          </button>
          {message && <span className={`text-sm ${message.ok ? 'text-emerald-700' : 'text-rose-600'}`}>{message.text}</span>}
        </div>
      </form>

      {rows.length > 0 && (
        <>
          <h4 className="mt-4 text-sm font-semibold text-slate-900">{c.mine}</h4>
          <ul className="mt-2 space-y-2">
            {rows.map((row) => (
              <li key={row.id} className="flex flex-wrap items-start justify-between gap-2 rounded-2xl border border-slate-200 px-4 py-2.5">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900">
                    {row.project?.key} · {c.scopes[row.scope]}{' '}
                    <span className={`ml-1 rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_STYLE[row.status]}`}>{c.status[row.status]}</span>
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">{formatDate(locale, row.requested_at, { time: true })} · {row.reason}</p>
                  {row.decision_note && <p className="mt-0.5 text-xs text-slate-700">↳ {row.decision_note}</p>}
                </div>
                {(row.status === 'pending' || row.status === 'approved') && (
                  <button type="button" onClick={() => void handleWithdraw(row)} className="rounded-xl px-2.5 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-100">
                    {c.withdraw}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

// ── the super admin's side ──────────────────────────────────────────────────

export function McpGrantAdminPanel() {
  const { c, locale } = useCopy()
  const [rows, setRows] = useState<GrantRow[]>([])
  const [loading, setLoading] = useState(true)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    const { data, error: loadError } = await supabase
      .from('member_mcp_grants')
      .select(ADMIN_SELECT)
      .in('status', ['pending', 'approved'])
      .order('requested_at', { ascending: true })
    if (!loadError) setRows((data ?? []) as unknown as GrantRow[])
    setLoading(false)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const pending = useMemo(() => rows.filter((r) => r.status === 'pending'), [rows])
  const active = useMemo(() => rows.filter((r) => r.status === 'approved'), [rows])
  const who = (row: GrantRow) => row.requester?.full_name || row.requester?.email || row.profile_id

  async function decide(row: GrantRow, decision: 'approve' | 'decline' | 'revoke') {
    if (decision === 'revoke' && !window.confirm(fill(c.revokeConfirm, { scope: c.scopes[row.scope], project: row.project?.key ?? '', who: who(row) }))) return
    setBusy(row.id)
    setError(null)
    const note = notes[row.id]?.trim() || null
    const { data, error: decideError } = await supabase.rpc('decide_member_mcp_grant', { p_id: row.id, p_decision: decision, p_note: note })
    setBusy(null)
    if (decideError) {
      setError(decideError.message)
      return
    }
    const status = (data as { status: GrantStatus }).status
    const statusRu = COPY.ru.status[status]
    const subject = fill(COPY.ru.notifyDecided, { project: row.project?.key ?? '', status: statusRu })
    const body = `${COPY.ru.scopes[row.scope]}${note ? `. ${note}` : ''}`
    await supabase.from('notifications').insert({
      project_id: row.project_id, profile_id: row.profile_id, task_id: null, notification_type: 'system', title: subject, body,
    })
    await notify({ recipient_ids: [row.profile_id], telegram_recipient_ids: [row.profile_id], project_id: row.project_id, subject, body_text: body })
    void load()
  }

  return (
    <section className="rounded-[28px] border-2 border-amber-200 bg-surface-card p-5 shadow-sm">
      <h2 className="flex items-center gap-2 text-lg font-semibold text-slate-900"><ShieldAlert size={18} className="text-amber-600" />{c.adminTitle}</h2>
      <p className="mt-1 text-sm text-slate-500">{c.adminHint}</p>
      {error && <p className="mt-2 text-sm text-rose-600">{error}</p>}

      <h3 className="mt-4 text-sm font-semibold text-slate-900">{c.pending}{pending.length ? ` · ${pending.length}` : ''}</h3>
      {loading ? (
        <LoaderCircle size={16} className="mt-2 animate-spin text-slate-400" />
      ) : pending.length === 0 ? (
        <p className="mt-1 text-sm text-slate-500">{c.noPending}</p>
      ) : (
        <ul className="mt-2 space-y-3">
          {pending.map((row) => (
            <li key={row.id} className="rounded-2xl border border-amber-200 bg-amber-50/50 px-4 py-3">
              <p className="text-sm font-semibold text-slate-900">
                {who(row)} <span className="font-normal text-slate-500">({row.requester?.email})</span> · {row.project?.key} · {c.scopes[row.scope]}
              </p>
              <p className="mt-1 whitespace-pre-wrap text-sm text-slate-700">{row.reason}</p>
              <p className="mt-1 text-xs text-slate-400">{formatDate(locale, row.requested_at, { time: true })}</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  value={notes[row.id] ?? ''}
                  onChange={(event) => setNotes((cur) => ({ ...cur, [row.id]: event.target.value }))}
                  maxLength={1000}
                  placeholder={c.note}
                  className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-sm outline-none focus:border-qira-pistachio"
                />
                <button
                  type="button"
                  disabled={busy === row.id}
                  onClick={() => void decide(row, 'approve')}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Check size={14} />{c.approve}
                </button>
                <button
                  type="button"
                  disabled={busy === row.id}
                  onClick={() => void decide(row, 'decline')}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-sm font-semibold text-rose-600 transition hover:bg-rose-50 disabled:opacity-50"
                >
                  <X size={14} />{c.decline}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <h3 className="mt-5 text-sm font-semibold text-slate-900">{c.active}</h3>
      {!loading && active.length === 0 ? (
        <p className="mt-1 text-sm text-slate-500">{c.noActive}</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {active.map((row) => (
            <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 px-4 py-2.5">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900">{who(row)} · {row.project?.key} · {c.scopes[row.scope]}</p>
                <p className="text-xs text-slate-500">{formatDate(locale, row.decided_at, { time: true })}{row.decision_note ? ` · ${row.decision_note}` : ''}</p>
              </div>
              <button
                type="button"
                disabled={busy === row.id}
                onClick={() => void decide(row, 'revoke')}
                className="rounded-xl px-2.5 py-1.5 text-sm font-medium text-rose-600 transition hover:bg-rose-50 disabled:opacity-50"
              >
                {c.revoke}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
