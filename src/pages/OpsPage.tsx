import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Copy, Download, Eye, EyeOff, Import, LoaderCircle, LogIn, Music, RefreshCw, Trash2, UserMinus, UserPlus } from 'lucide-react'
import { GlobalLayout } from '@/components/layout/GlobalLayout'
import { useAuthContext } from '@/auth/AuthContext'
import { useI18n } from '@/lib/i18n'
import { formatDate, formatPerson } from '@/lib/format'
import { calculateAverageCycleTimeHours, formatCycleTime } from '@/lib/ops'
import { canViewActivityLog } from '@/lib/permissions'
import { JiraImportWizard } from '@/components/jira/JiraImportWizard'
import { JiraQuickSync } from '@/components/jira/JiraQuickSync'
import { McpConnectPanel } from '@/components/ops/McpConnectPanel'
import { McpGrantAdminPanel } from '@/components/ops/McpGrants'
import {
  callLLM,
  DEFAULT_MODELS,
  getFallbackModelOptions,
  getLLMConfig,
  listLLMModels,
  setLLMConfig,
  type LLMModelOption,
  type LLMProvider,
} from '@/lib/ai'
import { useStore } from '@/store'
import {
  isTerminalStatus,
  WEBHOOK_EVENT_OPTIONS,
  type ActivityEvent,
  type ActivityEventType,
  type AgentAuditLogEntry,
  type AgentType,
  type Profile,
  type ProjectAutomationSettings,
  type ProjectWebhook,
  type Task,
  type WebhookEvent,
  type WebhookType,
} from '@/types'

const DAY_MS = 24 * 60 * 60 * 1000

interface MemberActivityStats {
  profileId: string
  name: string
  activityDay: number
  activityWeek: number
  activityMonth: number
  doneWeek: number
  doneMonth: number
  wip: number
  overdue: number
  avgCycleHours: number | null
}

function computeMemberStats(
  members: Profile[],
  tasks: Task[],
  activityEvents: ActivityEvent[],
): MemberActivityStats[] {
  const now = Date.now()
  const dayStart = new Date().setHours(0, 0, 0, 0)
  const weekStart = now - 7 * DAY_MS
  const monthStart = now - 30 * DAY_MS

  const statsByProfile = new Map<string, MemberActivityStats>()
  for (const member of members) {
    statsByProfile.set(member.id, {
      profileId: member.id,
      name: formatPerson(member) || member.email,
      activityDay: 0,
      activityWeek: 0,
      activityMonth: 0,
      doneWeek: 0,
      doneMonth: 0,
      wip: 0,
      overdue: 0,
      avgCycleHours: null,
    })
  }

  for (const event of activityEvents) {
    if (!event.profile_id) continue
    const entry = statsByProfile.get(event.profile_id)
    if (!entry) continue
    const ts = new Date(event.created_at).getTime()
    if (ts >= dayStart) entry.activityDay += 1
    if (ts >= weekStart) entry.activityWeek += 1
    if (ts >= monthStart) entry.activityMonth += 1
  }

  const cycleSamplesByProfile = new Map<string, Task[]>()
  for (const task of tasks) {
    const assigneeIds = task.assignee_ids?.length ? task.assignee_ids : (task.assignee_id ? [task.assignee_id] : [])
    for (const id of assigneeIds) {
      const entry = statsByProfile.get(id)
      if (!entry) continue

      if (task.status === 'in_progress') entry.wip += 1

      if (task.due_date && !isTerminalStatus(task.status) && task.status !== 'done' && new Date(task.due_date).getTime() < now) {
        entry.overdue += 1
      }

      if (task.status === 'done' && task.completed_at) {
        const completedTs = new Date(task.completed_at).getTime()
        if (completedTs >= weekStart) entry.doneWeek += 1
        if (completedTs >= monthStart) entry.doneMonth += 1
        const list = cycleSamplesByProfile.get(id) ?? []
        list.push(task)
        cycleSamplesByProfile.set(id, list)
      }
    }
  }

  for (const entry of statsByProfile.values()) {
    entry.avgCycleHours = calculateAverageCycleTimeHours(cycleSamplesByProfile.get(entry.profileId) ?? [])
  }

  return Array.from(statsByProfile.values()).sort((a, b) => b.activityMonth - a.activityMonth)
}

function pct(count: number, total: number): string {
  if (!total) return '—'
  return `${Math.round((count / total) * 100)}%`
}

function TeamActivityTable({ stats }: { stats: MemberActivityStats[] }) {
  const { t, locale } = useI18n()
  const totalDay = stats.reduce((sum, s) => sum + s.activityDay, 0)
  const totalWeek = stats.reduce((sum, s) => sum + s.activityWeek, 0)
  const totalMonth = stats.reduce((sum, s) => sum + s.activityMonth, 0)

  if (stats.length === 0) {
    return <p className="rounded-2xl bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">{t('ops.activity.empty')}</p>
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] border-collapse text-sm">
        <thead>
          <tr className="border-b border-slate-200 text-left text-xs font-semibold uppercase tracking-[0.08em] text-slate-500">
            <th className="py-2 pr-3">{t('ops.activity.person')}</th>
            <th className="px-3 py-2">{t('ops.activity.today')}</th>
            <th className="px-3 py-2">{t('ops.activity.thisWeek')}</th>
            <th className="px-3 py-2">{t('ops.activity.thisMonth')}</th>
            <th className="px-3 py-2">{t('ops.activity.doneWeek')}</th>
            <th className="px-3 py-2">{t('ops.activity.doneMonth')}</th>
            <th className="px-3 py-2">{t('ops.activity.wip')}</th>
            <th className="px-3 py-2">{t('ops.activity.overdue')}</th>
            <th className="py-2 pl-3">{t('ops.activity.cycleTime')}</th>
          </tr>
        </thead>
        <tbody>
          {stats.map((row) => (
            <tr key={row.profileId} className="border-b border-slate-100 last:border-0">
              <td className="py-2.5 pr-3 font-medium text-slate-900">{row.name}</td>
              <td className="px-3 py-2.5 text-slate-600">{row.activityDay} · {pct(row.activityDay, totalDay)}</td>
              <td className="px-3 py-2.5 text-slate-600">{row.activityWeek} · {pct(row.activityWeek, totalWeek)}</td>
              <td className="px-3 py-2.5 text-slate-600">{row.activityMonth} · {pct(row.activityMonth, totalMonth)}</td>
              <td className="px-3 py-2.5 text-slate-600">{row.doneWeek}</td>
              <td className="px-3 py-2.5 text-slate-600">{row.doneMonth}</td>
              <td className="px-3 py-2.5 text-slate-600">
                {row.wip > 0 && row.wip >= 5 ? (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-700">{row.wip}</span>
                ) : row.wip}
              </td>
              <td className="px-3 py-2.5">
                {row.overdue > 0 ? (
                  <span className="rounded-full bg-rose-100 px-2 py-0.5 text-xs font-semibold text-rose-700">{row.overdue}</span>
                ) : (
                  <span className="text-slate-600">0</span>
                )}
              </td>
              <td className="py-2.5 pl-3 text-slate-600">{formatCycleTime(locale, row.avgCycleHours)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const ACTIVITY_ICONS: Record<ActivityEventType, typeof LogIn> = {
  login: LogIn,
  view_task: Eye,
  download_attachment: Download,
  play_audio: Music,
  remove_member: UserMinus,
  add_member: UserPlus,
}

function ActivityEventRow({ event }: { event: ActivityEvent }) {
  const { t, locale } = useI18n()
  const Icon = ACTIVITY_ICONS[event.event_type]
  const who = formatPerson(event.profile) || t('common.none')

  const description = (() => {
    if (event.event_type === 'login') return t('ops.activity.login', { who })
    if (event.event_type === 'view_task') {
      const label = event.task ? `${event.task.key} — ${event.task.title}` : event.detail ?? ''
      return t('ops.activity.viewTask', { who, task: label })
    }
    if (event.event_type === 'download_attachment') return t('ops.activity.download', { who, file: event.detail ?? '' })
    if (event.event_type === 'play_audio') return t('ops.activity.playAudio', { who, file: event.detail ?? '' })
    if (event.event_type === 'remove_member') return t('ops.activity.removeMember', { who, member: event.detail ?? '' })
    return t('ops.activity.addMember', { who, member: event.detail ?? '' })
  })()

  return (
    <div className="flex items-start gap-3 rounded-2xl border border-slate-200 px-4 py-3">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
        <Icon size={15} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm text-slate-700">{description}</p>
        <p className="mt-0.5 text-xs text-slate-400">{formatDate(locale, event.created_at, { time: true })}</p>
      </div>
    </div>
  )
}

function AgentAuditLogRow({ entry }: { entry: AgentAuditLogEntry }) {
  const { t, locale } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const who = entry.agent ? formatPerson(entry.agent) : entry.agent_profile_id

  return (
    <div className="rounded-2xl border border-slate-200 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
              entry.agent_type === 'mcp' ? 'bg-indigo-100 text-indigo-700' : 'bg-emerald-100 text-emerald-700'
            }`}
          >
            {entry.agent_type === 'mcp' ? t('ops.agentAudit.filterMcp') : t('ops.agentAudit.filterInApp')}
          </span>
          <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-600">{entry.action_type}</span>
          <span className="text-sm text-slate-700">{who}</span>
          {entry.task && <span className="text-sm text-slate-500">→ {entry.task.key}</span>}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-400">{formatDate(locale, entry.created_at, { time: true })}</span>
          <CopyButton text={entry.id} />
        </div>
      </div>
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className="mt-2 text-xs font-semibold text-slate-500 underline"
      >
        {expanded ? t('ops.agentAudit.hideDetails') : t('ops.agentAudit.viewDetails')}
      </button>
      {expanded && (
        <pre className="mt-2 overflow-x-auto rounded-xl bg-slate-50 p-3 text-xs text-slate-600">
          {JSON.stringify({ payload: entry.payload, result: entry.result }, null, 2)}
        </pre>
      )}
    </div>
  )
}

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)

  async function handleCopy() {
    await navigator.clipboard.writeText(text)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className="inline-flex items-center gap-2 rounded-xl border border-slate-200 px-3 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-100"
    >
      <Copy size={15} />
      {copied ? t('ops.copied') : t('ops.copy')}
    </button>
  )
}

function ModelLibraryCard({
  option,
  selected,
  onSelect,
}: {
  option: LLMModelOption
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={[
        'w-full rounded-2xl border px-4 py-3 text-left transition',
        selected
          ? 'border-qira-pistachio bg-qira-pistachio-lt/20 shadow-sm'
          : 'border-slate-200 bg-surface-card hover:border-slate-300 hover:bg-slate-50',
      ].join(' ')}
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-semibold text-slate-900">{option.label}</p>
        {option.providerLabel && (
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
            {option.providerLabel}
          </span>
        )}
        {option.contextWindow && (
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
            {option.contextWindow}
          </span>
        )}
      </div>
      <p className="mt-1 text-xs font-semibold uppercase tracking-[0.12em] text-slate-400">{option.id}</p>
      {option.description && (
        <p className="mt-2 line-clamp-3 text-sm text-slate-500">{option.description}</p>
      )}
    </button>
  )
}

export function OpsPage() {
  const { t } = useI18n()
  const { profile } = useAuthContext()
  const fetchProjects = useStore((state) => state.fetchProjects)
  const fetchAutomationSettings = useStore((state) => state.fetchAutomationSettings)
  const fetchProjectWebhooks = useStore((state) => state.fetchProjectWebhooks)
  const activeProjectId = useStore((state) => state.activeProjectId)
  const activeProjectRole = useStore((state) => state.activeProjectRole)
  const automationSettings = useStore((state) => state.automationSettings)
  const projectWebhooks = useStore((state) => state.projectWebhooks)
  const activityEvents = useStore((state) => state.activityEvents)
  const fetchActivityEvents = useStore((state) => state.fetchActivityEvents)
  const agentAuditLog = useStore((state) => state.agentAuditLog)
  const fetchAgentAuditLog = useStore((state) => state.fetchAgentAuditLog)
  const members = useStore((state) => state.members)
  const tasks = useStore((state) => state.tasks)
  const updateAutomationSettings = useStore((state) => state.updateAutomationSettings)
  const createProjectWebhook = useStore((state) => state.createProjectWebhook)
  const deleteProjectWebhook = useStore((state) => state.deleteProjectWebhook)
  const testProjectWebhook = useStore((state) => state.testProjectWebhook)

  const canSeeActivityLog = canViewActivityLog(activeProjectRole, profile?.role === 'admin')
  const [activityLoading, setActivityLoading] = useState(false)
  const [agentAuditLoading, setAgentAuditLoading] = useState(false)
  const [agentTypeFilter, setAgentTypeFilter] = useState<'all' | AgentType>('all')
  const [agentTaskFilter, setAgentTaskFilter] = useState('')
  const memberStats = useMemo(
    () => (canSeeActivityLog ? computeMemberStats(members, tasks, activityEvents) : []),
    [canSeeActivityLog, members, tasks, activityEvents]
  )

  const initialAiConfig = useMemo(() => getLLMConfig(), [])

  const [jiraWizardOpen, setJiraWizardOpen] = useState(false)
  const [name, setName] = useState('')
  const [endpointUrl, setEndpointUrl] = useState('')
  const [secret, setSecret] = useState('')
  const [webhookType, setWebhookType] = useState<WebhookType>('discord')
  const [events, setEvents] = useState<WebhookEvent[]>(['task.created', 'task.updated'])
  const [webhookTest, setWebhookTest] = useState<Record<string, { ok: boolean; error?: string }>>({})
  const [aiProvider, setAiProvider] = useState<LLMProvider>(initialAiConfig.provider)
  const [aiModel, setAiModel] = useState(initialAiConfig.model)
  const [aiApiKey, setAiApiKey] = useState(initialAiConfig.apiKey)
  const [aiEndpoint, setAiEndpoint] = useState(initialAiConfig.customEndpoint ?? '')
  const [aiShowKey, setAiShowKey] = useState(false)
  const [aiSaved, setAiSaved] = useState(false)
  const [aiTestResult, setAiTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [aiTesting, setAiTesting] = useState(false)
  const [modelOptions, setModelOptions] = useState<LLMModelOption[]>(() => getFallbackModelOptions(initialAiConfig.provider))
  const [modelLibraryLoading, setModelLibraryLoading] = useState(false)

  const automationOptions: Array<{
    key: keyof Pick<ProjectAutomationSettings, 'auto_assign_on_start' | 'auto_close_parent_tasks' | 'auto_close_epics' | 'notify_on_unblock'>
    label: string
    hint: string
  }> = [
    { key: 'auto_assign_on_start', label: t('ops.automation.autoAssign'), hint: t('ops.automation.autoAssignHint') },
    { key: 'auto_close_parent_tasks', label: t('ops.automation.closeParent'), hint: t('ops.automation.closeParentHint') },
    { key: 'auto_close_epics', label: t('ops.automation.closeEpics'), hint: t('ops.automation.closeEpicsHint') },
    { key: 'notify_on_unblock', label: t('ops.automation.notifyUnblock'), hint: t('ops.automation.notifyUnblockHint') },
  ]

  const AI_PROVIDERS: Array<{ value: LLMProvider; label: string }> = [
    { value: 'openrouter', label: 'OpenRouter' },
    { value: 'gemini', label: 'Google Gemini' },
    { value: 'deepseek', label: 'DeepSeek' },
    { value: 'openai', label: 'OpenAI' },
    { value: 'custom', label: 'Custom (OpenAI-compatible)' },
  ]

  useEffect(() => {
    void fetchProjects()
  }, [fetchProjects])

  useEffect(() => {
    if (activeProjectId) {
      void Promise.all([fetchAutomationSettings(), fetchProjectWebhooks()])
    }
  }, [activeProjectId, fetchAutomationSettings, fetchProjectWebhooks])

  useEffect(() => {
    if (activeProjectId && canSeeActivityLog) void fetchActivityEvents()
  }, [activeProjectId, canSeeActivityLog, fetchActivityEvents])

  async function handleRefreshActivity() {
    setActivityLoading(true)
    try {
      await fetchActivityEvents()
    } finally {
      setActivityLoading(false)
    }
  }

  useEffect(() => {
    if (activeProjectId && canSeeActivityLog) void fetchAgentAuditLog()
  }, [activeProjectId, canSeeActivityLog, fetchAgentAuditLog])

  async function handleAgentAuditFilter() {
    setAgentAuditLoading(true)
    try {
      const trimmedTaskFilter = agentTaskFilter.trim()
      const matchedTask = trimmedTaskFilter
        ? tasks.find(
            (task) => task.key.toLowerCase() === trimmedTaskFilter.toLowerCase() || task.id === trimmedTaskFilter
          )
        : null
      await fetchAgentAuditLog({
        agentType: agentTypeFilter === 'all' ? undefined : agentTypeFilter,
        taskId: matchedTask?.id ?? (trimmedTaskFilter || undefined),
      })
    } finally {
      setAgentAuditLoading(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    const fallback = getFallbackModelOptions(aiProvider)
    setModelOptions(fallback)
    setModelLibraryLoading(false)

    const timeoutId = window.setTimeout(async () => {
      const shouldLoad =
        aiProvider === 'openrouter'
        || Boolean(aiApiKey.trim())

      if (!shouldLoad) return

      setModelLibraryLoading(true)
      const nextOptions = await listLLMModels(aiProvider, {
        apiKey: aiApiKey.trim(),
        customEndpoint: aiEndpoint.trim() || undefined,
      })

      if (cancelled) return

      setModelOptions(nextOptions)
      setModelLibraryLoading(false)

      if (aiProvider !== 'custom' && !nextOptions.some((option) => option.id === aiModel)) {
        setAiModel(nextOptions[0]?.id ?? DEFAULT_MODELS[aiProvider])
      }
    }, 350)

    return () => {
      cancelled = true
      window.clearTimeout(timeoutId)
    }
  }, [aiApiKey, aiEndpoint, aiModel, aiProvider])

  const restBase = `${import.meta.env.VITE_SUPABASE_URL}/rest/v1`
  const authHeaderExample = useMemo(
    () => `apikey: ${import.meta.env.VITE_SUPABASE_ANON_KEY}\nAuthorization: Bearer <user-access-token>`,
    []
  )
  const taskQueryExample = useMemo(
    () => `${restBase}/tasks?select=id,key,title,status,priority,assignee_id&project_id=eq.${activeProjectId ?? '<project-id>'}&order=updated_at.desc`,
    [activeProjectId, restBase]
  )
  const curlExample = useMemo(
    () => [
      `curl "${taskQueryExample}" \\`,
      `  -H "apikey: ${import.meta.env.VITE_SUPABASE_ANON_KEY}" \\`,
      '  -H "Authorization: Bearer <user-access-token>"',
    ].join('\n'),
    [taskQueryExample]
  )

  const selectedModelOption = useMemo(
    () => modelOptions.find((option) => option.id === aiModel) ?? null,
    [aiModel, modelOptions]
  )

  const modelSelectOptions = useMemo(() => {
    if (aiModel && !modelOptions.some((option) => option.id === aiModel)) {
      return [{ id: aiModel, label: aiModel }, ...modelOptions]
    }
    return modelOptions
  }, [aiModel, modelOptions])

  function handleAiProviderChange(provider: LLMProvider) {
    setAiProvider(provider)
    setAiModel(DEFAULT_MODELS[provider])
    setAiTestResult(null)
  }

  function handleAiSave() {
    setLLMConfig({
      provider: aiProvider,
      model: aiModel,
      apiKey: aiApiKey,
      customEndpoint: aiEndpoint || undefined,
    })
    setAiSaved(true)
    setTimeout(() => setAiSaved(false), 2000)
  }

  async function handleAiTest() {
    setAiTesting(true)
    setAiTestResult(null)

    setLLMConfig({
      provider: aiProvider,
      model: aiModel,
      apiKey: aiApiKey,
      customEndpoint: aiEndpoint || undefined,
    })

    const result = await callLLM([{ role: 'user', content: 'Say hello in one word' }], { maxTokens: 16 })

    setAiTesting(false)
    if (result.error) {
      setAiTestResult({ ok: false, message: `${t('ops.ai.testFail')}: ${result.error}` })
    } else {
      setAiTestResult({ ok: true, message: `${t('ops.ai.testOk')}: "${result.content}"` })
    }
  }

  async function handleWebhookSubmit(event: FormEvent) {
    event.preventDefault()
    if (!name.trim() || !endpointUrl.trim()) return

    await createProjectWebhook({
      name: name.trim(),
      endpoint_url: endpointUrl.trim(),
      secret: secret.trim(),
      events,
      webhook_type: webhookType,
    })

    setName('')
    setEndpointUrl('')
    setSecret('')
    setWebhookType('discord')
    setEvents(['task.created', 'task.updated'])
  }

  async function handleTestWebhook(webhook: ProjectWebhook) {
    setWebhookTest((prev) => ({ ...prev, [webhook.id]: { ok: true, error: '…' } }))
    const result = await testProjectWebhook(webhook)
    setWebhookTest((prev) => ({ ...prev, [webhook.id]: result }))
  }

  function toggleEvent(nextEvent: WebhookEvent) {
    setEvents((current) => (
      current.includes(nextEvent)
        ? current.filter((value) => value !== nextEvent)
        : [...current, nextEvent]
    ))
  }

  if (!activeProjectId) {
    return (
      <GlobalLayout>
        <div className="flex h-full min-h-0 flex-1 items-center justify-center p-6">
          <section className="rounded-[28px] bg-surface-card p-12 text-center shadow-sm">
            <h2 className="text-2xl font-semibold text-slate-900">{t('project.noProjects')}</h2>
            <p className="mt-2 text-sm text-slate-500">{t('project.noProjectsHint')}</p>
          </section>
        </div>
      </GlobalLayout>
    )
  }

  return (
    <GlobalLayout>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
        <section className="shrink-0 rounded-[28px] bg-surface-card px-5 py-3.5 shadow-sm">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h1 className="text-base font-semibold text-slate-900">{t('ops.title')}</h1>
            <span className="text-slate-300">·</span>
            <span className="text-sm text-slate-500">{t('ops.subtitle')}</span>
          </div>
        </section>

        <section className="rounded-[28px] bg-surface-card p-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">{t('ops.jira.title')}</h2>
              <p className="mt-1 text-sm text-slate-500">{t('ops.jira.subtitle')}</p>
            </div>
            <div className="flex flex-wrap items-start gap-2.5">
              <JiraQuickSync />
              <button
                type="button"
                onClick={() => setJiraWizardOpen(true)}
                className="inline-flex items-center gap-2 rounded-2xl bg-qira-pistachio px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-qira-pistachio-dk"
              >
                <Import size={16} />
                {t('ops.jira.openWizard')}
              </button>
            </div>
          </div>
        </section>

        {jiraWizardOpen && <JiraImportWizard onClose={() => setJiraWizardOpen(false)} />}

        {profile?.role === 'admin' && <McpGrantAdminPanel />}

        <McpConnectPanel />

        <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.08fr)_minmax(320px,0.92fr)]">
          <div className="space-y-4">
            <section className="rounded-[28px] bg-surface-card p-5 shadow-sm">
              <h2 className="text-lg font-semibold text-slate-900">{t('ops.automationTitle')}</h2>
              <p className="mt-1 text-sm text-slate-500">{t('ops.subtitle')}</p>

              <div className="mt-4 space-y-3">
                {automationOptions.map((option) => (
                  <label key={option.key} className="flex items-center justify-between gap-4 rounded-2xl border border-slate-200 px-4 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900">{option.label}</p>
                      <p className="mt-1 text-sm text-slate-500">{option.hint}</p>
                    </div>
                    <input
                      type="checkbox"
                      checked={Boolean(automationSettings?.[option.key])}
                      onChange={(event) => void updateAutomationSettings({ [option.key]: event.target.checked })}
                      className="h-5 w-5 shrink-0 rounded border-slate-300 text-qira-pistachio focus:ring-qira-pistachio"
                    />
                  </label>
                ))}
              </div>
            </section>

            <section className="rounded-[28px] bg-surface-card p-5 shadow-sm">
              <h2 className="text-lg font-semibold text-slate-900">{t('ops.webhooksTitle')}</h2>
              <form onSubmit={handleWebhookSubmit} className="mt-4 grid gap-3">
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t('ops.webhookName')}
                  className="rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-qira-pistachio"
                />
                <input
                  value={endpointUrl}
                  onChange={(event) => setEndpointUrl(event.target.value)}
                  placeholder={t('ops.webhookUrl')}
                  className="rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-qira-pistachio"
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <select
                    value={webhookType}
                    onChange={(event) => setWebhookType(event.target.value as WebhookType)}
                    className="rounded-2xl border border-slate-200 px-4 py-3 text-sm text-slate-700 outline-none focus:border-qira-pistachio"
                  >
                    <option value="discord">Discord</option>
                    <option value="slack">Slack</option>
                    <option value="generic">{t('ops.webhookGeneric')}</option>
                  </select>
                  <input
                    value={secret}
                    onChange={(event) => setSecret(event.target.value)}
                    placeholder={webhookType === 'generic' ? t('ops.webhookSecret') : t('ops.webhookSecretNA')}
                    disabled={webhookType !== 'generic'}
                    className="rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-qira-pistachio disabled:bg-slate-50 disabled:text-slate-400"
                  />
                </div>
                <p className="-mt-1 text-xs text-slate-400">{t('ops.webhookTypeHint')}</p>

                <div>
                  <p className="mb-2 text-xs font-semibold uppercase tracking-[0.12em] text-slate-500">{t('ops.webhookEvents')}</p>
                  <div className="flex flex-wrap gap-2">
                    {WEBHOOK_EVENT_OPTIONS.map((item) => (
                      <button
                        key={item}
                        type="button"
                        onClick={() => toggleEvent(item)}
                        className={[
                          'rounded-full px-3 py-1.5 text-xs font-semibold transition',
                          events.includes(item) ? 'bg-qira-pistachio text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200',
                        ].join(' ')}
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    className="rounded-2xl bg-qira-pistachio px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-qira-pistachio-dk"
                  >
                    {t('ops.createWebhook')}
                  </button>
                </div>
              </form>

              <div className="mt-4 space-y-3">
                {projectWebhooks.length === 0 ? (
                  <p className="rounded-2xl bg-slate-50 px-4 py-6 text-sm text-slate-500">{t('ops.noWebhooks')}</p>
                ) : (
                  projectWebhooks.map((webhook) => (
                    <div key={webhook.id} className="rounded-2xl border border-slate-200 px-4 py-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <p className="truncate text-sm font-semibold text-slate-900">{webhook.name}</p>
                            <span className="shrink-0 rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold uppercase text-indigo-600">
                              {webhook.webhook_type}
                            </span>
                          </div>
                          <p className="truncate text-sm text-slate-500">{webhook.endpoint_url}</p>
                          <div className="mt-2 flex flex-wrap gap-2">
                            {webhook.events.map((eventName) => (
                              <span key={eventName} className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
                                {eventName}
                              </span>
                            ))}
                          </div>
                          {webhookTest[webhook.id] && webhookTest[webhook.id].error !== '…' && (
                            <p className={`mt-2 text-xs font-medium ${webhookTest[webhook.id].ok ? 'text-emerald-600' : 'text-rose-600'}`}>
                              {webhookTest[webhook.id].ok ? t('ops.webhookTestOk') : `${t('ops.webhookTestFail')}: ${webhookTest[webhook.id].error}`}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => void handleTestWebhook(webhook)}
                            disabled={webhookTest[webhook.id]?.error === '…'}
                            className="rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
                          >
                            {webhookTest[webhook.id]?.error === '…' ? '…' : t('ops.webhookTest')}
                          </button>
                          <button
                            type="button"
                            onClick={() => void deleteProjectWebhook(webhook.id)}
                            className="rounded-xl p-2 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash2 size={16} />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>

          <section className="rounded-[28px] bg-surface-card p-5 shadow-sm">
            <h2 className="text-lg font-semibold text-slate-900">{t('ops.apiTitle')}</h2>
            <p className="mt-1 text-sm text-slate-500">{t('ops.apiSubtitle')}</p>

            <div className="mt-4 space-y-4">
              <div className="rounded-2xl border border-slate-200 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-slate-900">{t('ops.apiBase')}</p>
                  <CopyButton text={restBase} />
                </div>
                <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all rounded-2xl bg-slate-950 px-4 py-3 text-xs text-slate-100">{restBase}</pre>
              </div>

              <div className="rounded-2xl border border-slate-200 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-slate-900">{t('ops.apiProject')}</p>
                  <CopyButton text={activeProjectId} />
                </div>
                <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all rounded-2xl bg-slate-950 px-4 py-3 text-xs text-slate-100">{activeProjectId}</pre>
              </div>

              <div className="rounded-2xl border border-slate-200 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-slate-900">{t('ops.apiTasks')}</p>
                  <CopyButton text={curlExample} />
                </div>
                <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all rounded-2xl bg-slate-950 px-4 py-3 text-xs text-slate-100">{curlExample}</pre>
              </div>

              <div className="rounded-2xl border border-slate-200 p-4">
                <p className="text-sm font-semibold text-slate-900">Headers</p>
                <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all rounded-2xl bg-slate-950 px-4 py-3 text-xs text-slate-100">{authHeaderExample}</pre>
              </div>

              <div className="rounded-2xl border border-slate-200 p-4">
                <p className="text-sm font-semibold text-slate-900">JavaScript</p>
                <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all rounded-2xl bg-slate-950 px-4 py-3 text-xs text-slate-100">{[
                  'const { data } = await fetch(',
                  `  "${taskQueryExample}",`,
                  '  { headers: {',
                  `      apikey: "${import.meta.env.VITE_SUPABASE_ANON_KEY}",`,
                  '      Authorization: "Bearer <user-access-token>",',
                  '    }',
                  '  }',
                  ').then((response) => response.json())',
                ].join('\n')}</pre>
              </div>
            </div>
          </section>
        </div>

        <section className="rounded-[28px] bg-surface-card p-5 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">{t('ops.ai.title')}</h2>
              <p className="mt-1 text-sm text-slate-500">{t('ops.ai.hint')}</p>
            </div>
            <span className="rounded-full bg-slate-100 px-3 py-1 text-sm font-semibold text-slate-600">
              {t('ops.ai.modelsCount', { count: modelOptions.length })}
            </span>
          </div>

          <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(320px,0.52fr)_minmax(0,0.48fr)]">
            <div className="space-y-4">
              <div className="grid gap-3 md:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-xs font-semibold uppercase tracking-[0.1em] text-slate-500">
                    {t('ops.ai.provider')}
                  </label>
                  <select
                    value={aiProvider}
                    onChange={(event) => handleAiProviderChange(event.target.value as LLMProvider)}
                    className="w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-qira-pistachio"
                  >
                    {AI_PROVIDERS.map((provider) => (
                      <option key={provider.value} value={provider.value}>{provider.label}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1.5 block text-xs font-semibold uppercase tracking-[0.1em] text-slate-500">
                    {t('ops.ai.model')}
                  </label>
                  {aiProvider === 'custom' ? (
                    <input
                      value={aiModel}
                      onChange={(event) => setAiModel(event.target.value)}
                      placeholder={DEFAULT_MODELS[aiProvider]}
                      className="w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-qira-pistachio"
                    />
                  ) : (
                    <select
                      value={aiModel}
                      onChange={(event) => setAiModel(event.target.value)}
                      className="w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-qira-pistachio"
                    >
                      {modelSelectOptions.map((option) => (
                        <option key={option.id} value={option.id}>{option.label}</option>
                      ))}
                    </select>
                  )}
                  <p className="mt-1.5 text-xs text-slate-500">
                    {selectedModelOption?.id ?? aiModel ?? DEFAULT_MODELS[aiProvider]}
                  </p>
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-semibold uppercase tracking-[0.1em] text-slate-500">
                  {t('ops.ai.apiKey')}
                </label>
                <div className="relative">
                  <input
                    type={aiShowKey ? 'text' : 'password'}
                    value={aiApiKey}
                    onChange={(event) => setAiApiKey(event.target.value)}
                    placeholder="sk-..."
                    className="w-full rounded-2xl border border-slate-200 px-4 py-3 pr-12 text-sm outline-none focus:border-qira-pistachio"
                  />
                  <button
                    type="button"
                    onClick={() => setAiShowKey((value) => !value)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 transition hover:text-slate-700"
                  >
                    {aiShowKey ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>

              {aiProvider === 'custom' && (
                <div>
                  <label className="mb-1.5 block text-xs font-semibold uppercase tracking-[0.1em] text-slate-500">
                    {t('ops.ai.endpoint')}
                  </label>
                  <input
                    value={aiEndpoint}
                    onChange={(event) => setAiEndpoint(event.target.value)}
                    placeholder="https://your-provider.com/v1/chat/completions"
                    className="w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-qira-pistachio"
                  />
                </div>
              )}

              <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
                {t('ops.ai.modelHint')}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleAiSave}
                  className="rounded-2xl bg-qira-pistachio px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-qira-pistachio-dk"
                >
                  {aiSaved ? t('ops.ai.saved') : t('ops.ai.save')}
                </button>
                <button
                  type="button"
                  onClick={() => void handleAiTest()}
                  disabled={aiTesting || !aiApiKey.trim() || !aiModel.trim()}
                  className="inline-flex items-center gap-2 rounded-2xl border border-slate-200 px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:opacity-50"
                >
                  {aiTesting && <LoaderCircle size={16} className="animate-spin" />}
                  {aiTesting ? t('ops.ai.testing') : t('ops.ai.test')}
                </button>
              </div>

              {aiTestResult && (
                <div className={[
                  'rounded-2xl px-4 py-3 text-sm font-medium',
                  aiTestResult.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700',
                ].join(' ')}>
                  {aiTestResult.message}
                </div>
              )}
            </div>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold uppercase tracking-[0.12em] text-slate-500">{t('ops.ai.modelLibrary')}</h3>
                  <p className="mt-1 text-sm text-slate-500">{t('ops.ai.modelLibraryHint')}</p>
                </div>
                {modelLibraryLoading && (
                  <span className="inline-flex items-center gap-2 rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-600">
                    <LoaderCircle size={13} className="animate-spin" />
                    {t('ops.ai.loadingModels')}
                  </span>
                )}
              </div>

              <div className="mt-3 max-h-[480px] overflow-y-auto pr-1">
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
                  {modelOptions.map((option) => (
                    <ModelLibraryCard
                      key={option.id}
                      option={option}
                      selected={option.id === aiModel}
                      onSelect={() => setAiModel(option.id)}
                    />
                  ))}
                </div>
              </div>
            </div>
          </div>
        </section>

        {canSeeActivityLog && (
          <section className="rounded-[28px] bg-surface-card p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold text-slate-900">{t('ops.activity.title')}</h2>
                <p className="mt-1 text-sm text-slate-500">{t('ops.activity.subtitle')}</p>
              </div>
              <button
                type="button"
                onClick={() => void handleRefreshActivity()}
                disabled={activityLoading}
                className="inline-flex items-center gap-2 rounded-2xl border border-slate-200 px-3 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:opacity-50"
              >
                <RefreshCw size={14} className={activityLoading ? 'animate-spin' : ''} />
                {t('ops.activity.refresh')}
              </button>
            </div>

            <div className="mt-5">
              <h3 className="text-sm font-semibold uppercase tracking-[0.1em] text-slate-500">{t('ops.activity.byPerson')}</h3>
              <div className="mt-3">
                <TeamActivityTable stats={memberStats} />
              </div>
            </div>

            <div className="mt-6">
              <h3 className="text-sm font-semibold uppercase tracking-[0.1em] text-slate-500">{t('ops.activity.feed')}</h3>
              <div className="mt-3 space-y-2">
                {activityEvents.length === 0 ? (
                  <p className="rounded-2xl bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">{t('ops.activity.empty')}</p>
                ) : (
                  activityEvents.map((event) => <ActivityEventRow key={event.id} event={event} />)
                )}
              </div>
            </div>
          </section>
        )}

        {canSeeActivityLog && (
          <section className="rounded-[28px] bg-surface-card p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold text-slate-900">{t('ops.agentAudit.title')}</h2>
                <p className="mt-1 text-sm text-slate-500">{t('ops.agentAudit.subtitle')}</p>
              </div>
              <button
                type="button"
                onClick={() => void handleAgentAuditFilter()}
                disabled={agentAuditLoading}
                className="inline-flex items-center gap-2 rounded-2xl border border-slate-200 px-3 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:opacity-50"
              >
                <RefreshCw size={14} className={agentAuditLoading ? 'animate-spin' : ''} />
                {t('ops.agentAudit.refresh')}
              </button>
            </div>

            <div className="mt-4 flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-xs font-semibold text-slate-500">
                {t('ops.agentAudit.filterAgent')}
                <select
                  value={agentTypeFilter}
                  onChange={(event) => setAgentTypeFilter(event.target.value as 'all' | AgentType)}
                  className="rounded-xl border border-slate-200 px-3 py-2 text-sm text-slate-700"
                >
                  <option value="all">{t('ops.agentAudit.filterAll')}</option>
                  <option value="mcp">{t('ops.agentAudit.filterMcp')}</option>
                  <option value="in_app">{t('ops.agentAudit.filterInApp')}</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-semibold text-slate-500">
                {t('ops.agentAudit.filterTask')}
                <input
                  value={agentTaskFilter}
                  onChange={(event) => setAgentTaskFilter(event.target.value)}
                  placeholder={t('ops.agentAudit.filterTaskPlaceholder')}
                  className="rounded-xl border border-slate-200 px-3 py-2 text-sm text-slate-700"
                />
              </label>
              <button
                type="button"
                onClick={() => void handleAgentAuditFilter()}
                className="rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800"
              >
                {t('ops.agentAudit.applyFilter')}
              </button>
            </div>

            <div className="mt-4 space-y-2">
              {agentAuditLog.length === 0 ? (
                <p className="rounded-2xl bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">{t('ops.agentAudit.empty')}</p>
              ) : (
                agentAuditLog.map((entry) => <AgentAuditLogRow key={entry.id} entry={entry} />)
              )}
            </div>
          </section>
        )}
      </div>
    </GlobalLayout>
  )
}
