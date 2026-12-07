import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { Check, Copy, KeyRound, LoaderCircle, PlugZap, ShieldCheck, Trash2 } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { useI18n } from '@/lib/i18n'
import { formatDate } from '@/lib/format'
import { McpGrantRequestForm } from '@/components/ops/McpGrants'

// Personal MCP access for any project member: issue a token, pick a client,
// copy a ready config. The server side is supabase/functions/mcp-member —
// read tasks/comments/files of the person's own projects and add comments as
// them; it cannot change tasks.

const MCP_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/mcp-member`
const TOKEN_PLACEHOLDER = '<QIRA_TOKEN>'

interface TokenRow {
  id: string
  label: string
  token_hint: string
  created_at: string
  expires_at: string
  last_used_at: string | null
  revoked_at: string | null
}

type ClientId = 'claude-code' | 'codex' | 'cursor' | 'vscode' | 'connector'

const COPY = {
  en: {
    title: 'Connect an AI agent (MCP)',
    subtitle: 'Let Claude Code, Codex, Cursor, Claude.ai, ChatGPT or any MCP client read your Qira tasks and files and work on them outside Qira.',
    can: 'Your agent can',
    canList: ['read tasks, comments and the project map in projects you are a member of', 'open and download attachments', 'add comments as you — what was done, whom it concerns (@mentions notify people)'],
    cannot: 'It cannot',
    cannotList: ['change tasks: title, description, assignee, files, archive', 'create tasks or change status — unless a super admin grants it on request (below)', 'see projects you are not a member of; anything after you revoke the token or leave the project'],
    step1: '1. Create a personal token',
    labelPlaceholder: 'Where it is used, e.g. "Codex, work laptop"',
    create: 'Create token',
    once: 'Copy it now — it is shown only once. Anyone with it acts as you (read + comment).',
    test: 'Check connection',
    testOk: 'Connected as {who} · {tools} tools',
    testFail: 'Connection failed: {error}',
    step2: '2. Connect your client',
    step3: '3. Ask the agent',
    prompt: 'Example: "Take PROJ-42 from Qira, read the description and attachments, implement it, then leave a comment on the task with what was done and the PR link."',
    tokens: 'Your tokens',
    none: 'No tokens yet.',
    lastUsed: 'last used {date}',
    neverUsed: 'not used yet',
    expires: 'expires {date}',
    revoked: 'revoked',
    expired: 'expired',
    revoke: 'Revoke',
    revokeConfirm: 'Revoke token "{label}"? Clients using it stop working at once.',
    copied: 'Copied',
    url: 'Server URL',
    placeholderNote: 'Replace <QIRA_TOKEN> with your token (create one above — after creating, the snippets below fill it in).',
    clients: {
      'claude-code': { name: 'Claude Code', hint: 'Run in a terminal. --scope user makes it available in every folder.' },
      codex: { name: 'Codex', hint: 'Add to ~/.codex/config.toml, and put the token in the QIRA_MCP_TOKEN environment variable (then restart the terminal / Codex). On older Codex versions add experimental_use_rmcp_client = true at the top of the file.' },
      cursor: { name: 'Cursor / Windsurf / JSON', hint: '~/.cursor/mcp.json (or your client\'s MCP JSON config).' },
      vscode: { name: 'VS Code (Copilot)', hint: '.vscode/mcp.json in the project, or the user-level MCP config.' },
      connector: { name: 'Claude.ai / ChatGPT', hint: 'Settings → Connectors → Add custom connector. Paste this URL, leave OAuth fields empty. The token is inside the URL — treat the URL as a password.' },
    },
  },
  ru: {
    title: 'Подключение AI-агента (MCP)',
    subtitle: 'Claude Code, Codex, Cursor, Claude.ai, ChatGPT или любой MCP-клиент сможет читать ваши задачи и файлы Qira и работать с ними вне Qira.',
    can: 'Агент может',
    canList: ['читать задачи, комментарии и карту проекта — в проектах, где вы участник', 'открывать и скачивать вложения', 'добавлять комментарии от вашего имени — что сделано, кого касается (@упоминания присылают уведомления)'],
    cannot: 'Агент не может',
    cannotList: ['менять задачи: заголовок, описание, исполнителя, файлы, архив', 'создавать задачи и менять статус — только если супер-админ выдаст право по запросу (ниже)', 'видеть проекты, где вы не участник; ничего — после отзыва токена или выхода из проекта'],
    step1: '1. Создайте личный токен',
    labelPlaceholder: 'Где используется, например «Codex, рабочий ноутбук»',
    create: 'Создать токен',
    once: 'Скопируйте сейчас — токен показывается один раз. Кто им владеет, действует от вашего имени (чтение + комментарии).',
    test: 'Проверить подключение',
    testOk: 'Подключено как {who} · инструментов: {tools}',
    testFail: 'Не удалось подключиться: {error}',
    step2: '2. Подключите клиент',
    step3: '3. Попросите агента',
    prompt: 'Например: «Возьми из Qira задачу PROJ-42, прочитай описание и вложения, реализуй, потом оставь в задаче комментарий: что сделано и ссылка на PR».',
    tokens: 'Ваши токены',
    none: 'Токенов пока нет.',
    lastUsed: 'использован {date}',
    neverUsed: 'ещё не использовался',
    expires: 'действует до {date}',
    revoked: 'отозван',
    expired: 'истёк',
    revoke: 'Отозвать',
    revokeConfirm: 'Отозвать токен «{label}»? Клиенты с ним сразу перестанут работать.',
    copied: 'Скопировано',
    url: 'Адрес сервера',
    placeholderNote: 'Замените <QIRA_TOKEN> своим токеном (создайте выше — после создания он подставится в примеры сам).',
    clients: {
      'claude-code': { name: 'Claude Code', hint: 'Выполните в терминале. --scope user — доступно в любой папке.' },
      codex: { name: 'Codex', hint: 'Добавьте в ~/.codex/config.toml, а токен положите в переменную окружения QIRA_MCP_TOKEN (затем перезапустите терминал / Codex). В старых версиях Codex добавьте в начало файла experimental_use_rmcp_client = true.' },
      cursor: { name: 'Cursor / Windsurf / JSON', hint: '~/.cursor/mcp.json (или JSON-конфиг MCP вашего клиента).' },
      vscode: { name: 'VS Code (Copilot)', hint: '.vscode/mcp.json в проекте или пользовательский MCP-конфиг.' },
      connector: { name: 'Claude.ai / ChatGPT', hint: 'Настройки → Connectors (Коннекторы) → Add custom connector. Вставьте этот адрес, поля OAuth оставьте пустыми. Токен внутри адреса — храните адрес как пароль.' },
    },
  },
} as const

function interpolate(text: string, vars: Record<string, string | number>) {
  return Object.entries(vars).reduce((out, [k, v]) => out.split(`{${k}}`).join(String(v)), text)
}

function snippets(token: string): Record<ClientId, { code: string; extra?: string }> {
  return {
    'claude-code': {
      code: `claude mcp add --scope user --transport http qira ${MCP_URL} --header "Authorization: Bearer ${token}"`,
    },
    codex: {
      code: `[mcp_servers.qira]\nurl = "${MCP_URL}"\nbearer_token_env_var = "QIRA_MCP_TOKEN"`,
      extra: `# macOS / Linux (~/.zshrc or ~/.bashrc)\nexport QIRA_MCP_TOKEN="${token}"\n\n# Windows (PowerShell)\nsetx QIRA_MCP_TOKEN "${token}"`,
    },
    cursor: {
      code: JSON.stringify({ mcpServers: { qira: { url: MCP_URL, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
    },
    vscode: {
      code: JSON.stringify({ servers: { qira: { type: 'http', url: MCP_URL, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
    },
    connector: { code: `${MCP_URL}/t/${token}` },
  }
}

function CopyBlock({ text, copiedLabel }: { text: string; copiedLabel: string }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // clipboard blocked — the text is selectable anyway
    }
  }
  return (
    <div className="relative">
      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-xl bg-slate-900 p-3 pr-12 font-mono text-xs text-slate-100">{text}</pre>
      <button
        type="button"
        onClick={() => void copy()}
        title={copiedLabel}
        className="absolute right-2 top-2 rounded-lg bg-white/10 p-1.5 text-slate-100 transition hover:bg-white/20"
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  )
}

export function McpConnectPanel() {
  const { locale } = useI18n()
  const c = COPY[locale === 'ru' ? 'ru' : 'en']
  const [tokens, setTokens] = useState<TokenRow[]>([])
  const [loading, setLoading] = useState(true)
  const [label, setLabel] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [freshToken, setFreshToken] = useState<string | null>(null)
  const [client, setClient] = useState<ClientId>('claude-code')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    const { data, error: loadError } = await supabase
      .from('member_mcp_tokens')
      .select('id, label, token_hint, created_at, expires_at, last_used_at, revoked_at')
      .order('created_at', { ascending: false })
    // Before the migration is applied the table is missing: show the panel without the list.
    if (!loadError) setTokens((data ?? []) as TokenRow[])
    setLoading(false)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function handleCreate(event: FormEvent) {
    event.preventDefault()
    setCreating(true)
    setError(null)
    setTestResult(null)
    const { data, error: createError } = await supabase.rpc('create_member_mcp_token', { p_label: label })
    setCreating(false)
    if (createError) {
      setError(createError.message)
      return
    }
    setFreshToken((data as { token: string }).token)
    setLabel('')
    void load()
  }

  async function handleRevoke(row: TokenRow) {
    if (!window.confirm(interpolate(c.revokeConfirm, { label: row.label }))) return
    const { error: revokeError } = await supabase.rpc('revoke_member_mcp_token', { p_id: row.id })
    if (revokeError) setError(revokeError.message)
    void load()
  }

  async function handleTest() {
    if (!freshToken) return
    setTesting(true)
    setTestResult(null)
    try {
      const call = async (id: number, method: string, params: Record<string, unknown> = {}) => {
        const res = await fetch(MCP_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${freshToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        })
        const body = await res.json().catch(() => null)
        if (!res.ok || !body || body.error) throw new Error(body?.error?.message ?? `HTTP ${res.status}`)
        return body.result
      }
      const init = await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qira-ops-check', version: '1' } })
      const list = await call(2, 'tools/list')
      const who = String(init?.instructions ?? '').match(/acting as (.+?)\.?$/m)?.[1] ?? '—'
      setTestResult({ ok: true, text: interpolate(c.testOk, { who, tools: list?.tools?.length ?? 0 }) })
    } catch (err) {
      setTestResult({ ok: false, text: interpolate(c.testFail, { error: err instanceof Error ? err.message : String(err) }) })
    } finally {
      setTesting(false)
    }
  }

  const shown = useMemo(() => snippets(freshToken ?? TOKEN_PLACEHOLDER), [freshToken])
  const now = Date.now()

  return (
    <section className="rounded-[28px] bg-surface-card p-5 shadow-sm">
      <div className="flex items-start gap-3">
        <PlugZap size={20} className="mt-0.5 shrink-0 text-qira-pistachio" />
        <div>
          <h2 className="text-lg font-semibold text-slate-900">{c.title}</h2>
          <p className="mt-1 text-sm text-slate-500">{c.subtitle}</p>
        </div>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 px-4 py-3">
          <p className="flex items-center gap-1.5 text-sm font-semibold text-emerald-800"><ShieldCheck size={15} />{c.can}</p>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-sm text-emerald-900">{c.canList.map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
        <div className="rounded-2xl border border-slate-200 px-4 py-3">
          <p className="text-sm font-semibold text-slate-700">{c.cannot}</p>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-sm text-slate-600">{c.cannotList.map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
      </div>

      <h3 className="mt-5 text-sm font-semibold text-slate-900">{c.step1}</h3>
      <form onSubmit={handleCreate} className="mt-2 flex flex-wrap gap-2">
        <input
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          maxLength={80}
          placeholder={c.labelPlaceholder}
          className="min-w-0 flex-1 rounded-2xl border border-slate-200 px-4 py-2.5 text-sm outline-none focus:border-qira-pistachio"
        />
        <button
          type="submit"
          disabled={creating}
          className="inline-flex items-center gap-2 rounded-2xl bg-qira-pistachio px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-qira-pistachio-dk disabled:opacity-60"
        >
          {creating ? <LoaderCircle size={16} className="animate-spin" /> : <KeyRound size={16} />}
          {c.create}
        </button>
      </form>
      {error && <p className="mt-2 text-sm text-rose-600">{error}</p>}

      {freshToken && (
        <div className="mt-3 space-y-2 rounded-2xl border border-amber-200 bg-amber-50 p-3">
          <p className="text-sm font-medium text-amber-900">{c.once}</p>
          <CopyBlock text={freshToken} copiedLabel={c.copied} />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={testing}
              className="inline-flex items-center gap-2 rounded-xl border border-amber-300 bg-white px-3 py-1.5 text-sm font-semibold text-amber-900 transition hover:bg-amber-100 disabled:opacity-60"
            >
              {testing && <LoaderCircle size={14} className="animate-spin" />}
              {c.test}
            </button>
            {testResult && <span className={`text-sm ${testResult.ok ? 'text-emerald-700' : 'text-rose-600'}`}>{testResult.text}</span>}
          </div>
        </div>
      )}

      <h3 className="mt-5 text-sm font-semibold text-slate-900">{c.step2}</h3>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {(Object.keys(c.clients) as ClientId[]).map((id) => (
          <button
            key={id}
            type="button"
            onClick={() => setClient(id)}
            className={`rounded-full px-3 py-1.5 text-sm font-medium transition ${
              client === id ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            {c.clients[id].name}
          </button>
        ))}
      </div>
      <p className="mt-2 text-sm text-slate-500">{c.clients[client].hint}</p>
      <div className="mt-2 space-y-2">
        <CopyBlock text={shown[client].code} copiedLabel={c.copied} />
        {shown[client].extra && <CopyBlock text={shown[client].extra!} copiedLabel={c.copied} />}
      </div>
      {!freshToken && <p className="mt-2 text-xs text-slate-400">{c.placeholderNote}</p>}
      <p className="mt-2 text-xs text-slate-400">{c.url}: <span className="font-mono">{MCP_URL}</span></p>

      <h3 className="mt-5 text-sm font-semibold text-slate-900">{c.step3}</h3>
      <p className="mt-1 text-sm text-slate-600">{c.prompt}</p>

      <McpGrantRequestForm />

      <h3 className="mt-5 text-sm font-semibold text-slate-900">{c.tokens}</h3>
      {loading ? (
        <LoaderCircle size={16} className="mt-2 animate-spin text-slate-400" />
      ) : tokens.length === 0 ? (
        <p className="mt-1 text-sm text-slate-500">{c.none}</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {tokens.map((row) => {
            const expired = new Date(row.expires_at).getTime() <= now
            const dead = Boolean(row.revoked_at) || expired
            return (
              <li key={row.id} className={`flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 px-4 py-2.5 ${dead ? 'opacity-60' : ''}`}>
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-slate-900">
                    {row.label} <span className="font-mono text-xs font-normal text-slate-400">…{row.token_hint}</span>
                  </p>
                  <p className="text-xs text-slate-500">
                    {row.revoked_at
                      ? c.revoked
                      : expired
                        ? c.expired
                        : [
                            row.last_used_at ? interpolate(c.lastUsed, { date: formatDate(locale, row.last_used_at, { time: true }) }) : c.neverUsed,
                            interpolate(c.expires, { date: formatDate(locale, row.expires_at) }),
                          ].join(' · ')}
                  </p>
                </div>
                {!dead && (
                  <button
                    type="button"
                    onClick={() => void handleRevoke(row)}
                    className="inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-sm font-medium text-rose-600 transition hover:bg-rose-50"
                  >
                    <Trash2 size={14} />
                    {c.revoke}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
