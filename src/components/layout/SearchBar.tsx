import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Check, ChevronDown, Hash, Search, X } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { useI18n } from '@/lib/i18n'
import { projectPath, type AppSection } from '@/lib/projectRoutes'
import { normalizeSearchText, parseTaskSearch } from '@/lib/taskSearch'
import { hasSearchFilters, matchesMapBlock, passesSearchFilters, useSectionSearch, type SearchFilters } from '@/lib/sectionSearch'
import { UNASSIGNED, useSearchStore } from '@/store/searchStore'
import { useStore } from '@/store'
import type { IssueType, TaskStatus } from '@/types'

// The search row under the top bar, in the project sections only:
//
//  1. "By number" — a task key with Google-Maps-style completion: the best
//     match is written ahead of the cursor in grey (Tab / → takes it), the list
//     below shows the nearest numbers (the exact one, then one digit longer,
//     then two), Enter opens the task wherever it lives.
//  2. "Search in section" — Jira's quick search (key, title, description,
//     labels, comments) plus its basic search (type, status, assignee). It
//     narrows the section you are in (backlog, board, map — not the archive),
//     and says where else the same query finds something, with links that keep
//     the query.

type SearchSection = Extract<AppSection, 'backlog' | 'board' | 'map'>

export function searchSectionFromPathname(pathname: string): SearchSection | null {
  const m = pathname.match(/^\/projects\/[^/]+\/(backlog|board|map)\/?$/)
  return m ? (m[1] as SearchSection) : null
}

export function SearchBar() {
  const location = useLocation()
  const section = searchSectionFromPathname(location.pathname)
  const activeProjectId = useStore((s) => s.activeProjectId)
  if (!section || !activeProjectId) return null
  return (
    <div className="relative z-30 shrink-0 border-b border-slate-200 bg-surface-card px-3 py-1.5 sm:px-4">
      <div className="flex flex-wrap items-center gap-2">
        <KeySearch section={section} />
        <SectionSearch section={section} />
      </div>
      {/* Under the search field, starting where it starts — clear of the
          filter dropdowns that open on the right. */}
      <div className="flex gap-2">
        <div className="hidden w-52 shrink-0 sm:block lg:mr-6 lg:w-[196px] xl:w-[204px]" />
        <AlsoFound section={section} />
      </div>
    </div>
  )
}

// ── 1. By number ────────────────────────────────────────────────────────────

interface KeyHit { kind: 'task'; id: string; key: string; title: string; status: TaskStatus; project_id: string }
interface ProjectHit { kind: 'project'; id: string; key: string; name: string }
type KeySuggestion = KeyHit | ProjectHit

const KEY_DASHES = /\s*[-‐‑‒–—―−_]+\s*|\s+/g

// Keys typed with the Russian layout on: "ЗКЩЗФ-12" is "PROPA-12".
const RU_TO_EN: Record<string, string> = {
  Й: 'Q', Ц: 'W', У: 'E', К: 'R', Е: 'T', Н: 'Y', Г: 'U', Ш: 'I', Щ: 'O', З: 'P',
  Ф: 'A', Ы: 'S', В: 'D', А: 'F', П: 'G', Р: 'H', О: 'J', Л: 'K', Д: 'L',
  Я: 'Z', Ч: 'X', С: 'C', М: 'V', И: 'B', Т: 'N', Ь: 'M',
}

function stripZeros(num: string): string {
  return num.replace(/^0+(?=\d)/, '')
}

/**
 * Any way of typing a task number → project prefix + number; null = no number.
 *   "PROPA-12", "propa 12", "propa12", "propa - 12", "#12", "12" (current project),
 *   "ЗКЩЗФ-12" (Russian layout), and a number among words: "задача 12",
 *   "propa task 12", "смотри PROPA-12 пожалуйста".
 * Letters alone ("pro") complete a project key.
 */
function parseKeyInput(
  raw: string,
  currentKey: string | undefined,
  projectKeys: string[],
): { prefix: string; num: string; explicitPrefix: boolean } | null {
  const upper = raw.trim().toUpperCase().replace(/^#/, '')
  if (!upper) return null
  const isKey = (word: string) => projectKeys.some((k) => k.toUpperCase().startsWith(word))
  const variants = [upper]
  if (/[А-ЯЁ]/.test(upper)) variants.push(upper.replace(/[А-ЯЁ]/g, (ch) => RU_TO_EN[ch] ?? ch))

  for (const v of variants) {
    const s = v.replace(KEY_DASHES, '-')
    let m = s.match(/^#?0*(\d+)$/)
    if (m) return currentKey ? { prefix: currentKey, num: m[1], explicitPrefix: false } : null
    m = s.match(/^([A-Z][A-Z0-9]*)-#?(\d*)$/) ?? s.match(/^([A-Z]+)(\d+)$/)
    if (m && isKey(m[1])) return { prefix: m[1], num: stripZeros(m[2]), explicitPrefix: true }
    m = s.match(/^([A-Z][A-Z0-9]*)$/)
    if (m && isKey(m[1])) return { prefix: m[1], num: '', explicitPrefix: true }
  }

  // Words around the number: a project key anywhere before it wins, otherwise
  // the number belongs to the current project.
  for (const v of variants) {
    const words = v.split(/[^A-Z0-9#]+/).filter(Boolean)
    let keyWord: string | null = null
    for (const word of words) {
      const joined = word.match(/^#?([A-Z]+)(\d+)$/)
      if (joined && isKey(joined[1])) return { prefix: joined[1], num: stripZeros(joined[2]), explicitPrefix: true }
      const number = word.match(/^#?(\d+)$/)
      if (number && keyWord) return { prefix: keyWord, num: stripZeros(number[1]), explicitPrefix: true }
      if (/^[A-Z][A-Z0-9]*$/.test(word) && projectKeys.some((k) => k.toUpperCase() === word)) keyWord = word
    }
  }
  const lastNumber = upper.match(/(\d+)(?!.*\d)/)
  if (lastNumber && currentKey) return { prefix: currentKey, num: stripZeros(lastNumber[1]), explicitPrefix: false }
  return null
}

function keyNumber(key: string): number {
  const n = Number(key.slice(key.lastIndexOf('-') + 1))
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER
}

function suggestionText(item: KeySuggestion): string {
  return item.kind === 'task' ? item.key : `${item.key}-`
}

function KeySearch({ section }: { section: SearchSection }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const projects = useStore((s) => s.projects)
  const activeProjectId = useStore((s) => s.activeProjectId)
  const storeTasks = useStore((s) => s.tasks)
  const setOpenTaskId = useStore((s) => s.setOpenTaskId)
  const currentKey = projects.find((p) => p.id === activeProjectId)?.key

  const [value, setValue] = useState('')
  const [suggestions, setSuggestions] = useState<KeySuggestion[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [focused, setFocused] = useState(false)
  const [searched, setSearched] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const requestRef = useRef(0)

  useEffect(() => {
    function onMouseDown(event: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) setFocused(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [])

  useEffect(() => {
    const parsed = parseKeyInput(value, currentKey, projects.map((p) => p.key))
    const request = ++requestRef.current
    if (!parsed) { setSuggestions([]); setSearched(Boolean(value.trim())); return }

    const exact = projects.find((p) => p.key.toUpperCase() === parsed.prefix)
    const byPrefix = projects.filter((p) => p.key.toUpperCase().startsWith(parsed.prefix))
    // Letters only: complete the project key ("pro" → "PROPA-").
    if (!parsed.num) {
      const list = (exact ? [exact, ...byPrefix.filter((p) => p !== exact)] : byPrefix)
        .slice(0, 6)
        .map((p): ProjectHit => ({ kind: 'project', id: p.id, key: p.key, name: p.name }))
      setSuggestions(list)
      setActiveIndex(0)
      setSearched(true)
      return
    }
    const targets = exact ? [exact] : byPrefix.slice(0, 3)
    if (targets.length === 0) { setSuggestions([]); setSearched(true); return }

    // The nearest keys: the number itself, then one digit more, then two —
    // "PROPA-1" → 1, 10–19, 100–199 — as an exact `in` list, so the order is
    // by closeness and not by text sort (where 1000 comes before 2).
    const keys: string[] = []
    for (const p of targets) {
      const base = `${p.key}-${parsed.num}`
      keys.push(base)
      for (let d = 0; d < 10; d += 1) keys.push(`${base}${d}`)
      for (let d = 0; d < 100; d += 1) keys.push(`${base}${String(d).padStart(2, '0')}`)
    }
    const handle = window.setTimeout(async () => {
      const { data } = await supabase
        .from('tasks')
        .select('id, key, title, status, project_id')
        .in('key', keys)
        .in('project_id', targets.map((p) => p.id))
        .neq('status', 'deleted')
        .limit(400)
      if (request !== requestRef.current) return
      const hits = ((data ?? []) as Omit<KeyHit, 'kind'>[])
        .map((row): KeyHit => ({ kind: 'task', ...row }))
        .sort((a, b) => a.key.length - b.key.length || keyNumber(a.key) - keyNumber(b.key) || a.key.localeCompare(b.key))
        .slice(0, 8)
      setSuggestions(hits)
      setActiveIndex(0)
      setSearched(true)
    }, 120)
    return () => window.clearTimeout(handle)
  }, [value, currentKey, projects])

  const top = suggestions[0]
  const typed = value.trim().toUpperCase().replace(KEY_DASHES, '-')
  const completion = top ? suggestionText(top) : ''
  const ghost = top && value && completion.startsWith(typed) && completion.length > typed.length && value === value.trimStart()
    ? completion.slice(typed.length)
    : ''
  const sideHint = top && value && !ghost && completion !== typed ? completion : ''

  function accept(item: KeySuggestion | undefined) {
    if (!item) return
    setValue(suggestionText(item))
    window.setTimeout(() => inputRef.current?.focus(), 0)
  }

  function openTask(hit: KeyHit) {
    setFocused(false)
    setValue('')
    inputRef.current?.blur()
    const loadedHere = hit.project_id === activeProjectId && storeTasks.some((task) => task.id === hit.id)
    const archived = hit.status === 'archived'
    // Already in the lists of this section: open the drawer in place.
    if (loadedHere && (!archived || section === 'backlog' || section === 'map')) {
      setOpenTaskId(hit.id)
      return
    }
    const projectKey = projects.find((p) => p.id === hit.project_id)?.key
    if (!projectKey) return
    // The drawer picks ?task= up once the section has loaded its tasks.
    navigate(`${projectPath(projectKey, archived ? 'archive' : 'backlog')}?task=${encodeURIComponent(hit.id)}`)
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    const atEnd = event.currentTarget.selectionStart === value.length
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((i) => Math.min(i + 1, suggestions.length - 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((i) => Math.max(i - 1, 0))
    } else if ((event.key === 'Tab' || (event.key === 'ArrowRight' && atEnd)) && (ghost || sideHint)) {
      event.preventDefault()
      accept(top)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const item = suggestions[activeIndex] ?? top
      if (!item) return
      if (item.kind === 'task') openTask(item)
      else accept(item)
    } else if (event.key === 'Escape') {
      setValue('')
      inputRef.current?.blur()
      setFocused(false)
    }
  }

  const projectName = (id: string) => projects.find((p) => p.id === id)?.key ?? ''
  const showList = focused && value.trim() !== '' && (suggestions.length > 0 || searched)

  return (
    <div ref={boxRef} className="relative w-full rounded-lg bg-slate-100 transition focus-within:bg-surface-card sm:w-52 lg:w-[196px] xl:w-[204px]">
      <Hash size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
      {/* Grey completion drawn behind the input, aligned with what is typed. */}
      <div aria-hidden className="pointer-events-none absolute inset-0 flex items-center overflow-hidden whitespace-pre py-1 pl-8 pr-2 text-sm">
        <span className="invisible">{value}</span>
        <span className="text-slate-400">{ghost}</span>
      </div>
      <input
        ref={inputRef}
        value={value}
        onChange={(event) => { setValue(event.target.value); setFocused(true) }}
        onFocus={() => setFocused(true)}
        onKeyDown={onKeyDown}
        placeholder={currentKey ? t('search.keyPlaceholder', { key: currentKey }) : t('search.keyPlaceholderNoProject')}
        aria-label={t('search.keyLabel')}
        spellCheck={false}
        autoComplete="off"
        className="relative h-8 w-full rounded-lg border border-slate-300 bg-transparent py-1 pl-8 pr-2 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
      />
      {sideHint && (
        <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-500">
          ⇥ {sideHint}
        </span>
      )}

      {showList && (
        <div className="absolute left-0 top-[calc(100%+4px)] z-50 w-[min(26rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border border-slate-200 bg-surface-card p-1 shadow-2xl">
          {suggestions.length === 0 ? (
            <p className="px-3 py-2.5 text-sm text-slate-500">{t('search.keyNothing')}</p>
          ) : (
            suggestions.map((item, index) => (
              <button
                key={`${item.kind}-${item.id}`}
                type="button"
                onMouseEnter={() => setActiveIndex(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => (item.kind === 'task' ? openTask(item) : accept(item))}
                className={[
                  'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition',
                  index === activeIndex ? 'bg-qira-pistachio-lt' : 'hover:bg-slate-50',
                ].join(' ')}
              >
                <span className="shrink-0 font-semibold text-slate-900">
                  <HighlightPrefix text={suggestionText(item)} prefix={typed} />
                </span>
                <span className="min-w-0 flex-1 truncate text-slate-600">
                  {item.kind === 'task' ? item.title : item.name}
                </span>
                {item.kind === 'task' && item.project_id !== activeProjectId && (
                  <span className="shrink-0 text-[11px] text-slate-400">{projectName(item.project_id)}</span>
                )}
                {item.kind === 'task' && (item.status === 'archived' || item.status === 'cancelled') && (
                  <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-500">
                    {item.status === 'archived' ? t('search.inArchive') : t('status.cancelled')}
                  </span>
                )}
              </button>
            ))
          )}
          <p className="border-t border-slate-100 px-2.5 pb-1 pt-1.5 text-[11px] text-slate-400">{t('search.keyHelp')}</p>
        </div>
      )}
    </div>
  )
}

function HighlightPrefix({ text, prefix }: { text: string; prefix: string }) {
  if (prefix && text.toUpperCase().startsWith(prefix)) {
    return (
      <>
        <span>{text.slice(0, prefix.length)}</span>
        <span className="font-normal text-slate-500">{text.slice(prefix.length)}</span>
      </>
    )
  }
  return <>{text}</>
}

// ── 2. Search in section ────────────────────────────────────────────────────

const TYPE_OPTIONS: IssueType[] = ['task', 'story', 'bug']
const STATUS_OPTIONS: Record<SearchSection, TaskStatus[]> = {
  backlog: ['todo', 'in_progress', 'done'],
  board: ['todo', 'in_progress', 'done', 'cancelled'],
  map: [],
}

function SectionSearch({ section }: { section: SearchSection }) {
  const { t } = useI18n()
  const members = useStore((s) => s.members)
  const { text, filters } = useSectionSearch()
  const setText = useSearchStore((s) => s.setText)
  const setTypes = useSearchStore((s) => s.setTypes)
  const setStatuses = useSearchStore((s) => s.setStatuses)
  const setAssignees = useSearchStore((s) => s.setAssignees)
  const clearAll = useSearchStore((s) => s.clearAll)

  const filtersApply = section !== 'map'
  const statusOptions = STATUS_OPTIONS[section]
  const anything = Boolean(text.trim()) || (filtersApply && hasSearchFilters(filters))

  const assigneeOptions = useMemo(
    () => [
      { value: UNASSIGNED, label: t('search.unassigned') },
      ...members
        .slice()
        .sort((a, b) => (a.full_name || a.email).localeCompare(b.full_name || b.email))
        .map((m) => ({ value: m.id, label: m.full_name || m.email })),
    ],
    [members, t],
  )

  return (
    <>
      <div className="relative min-w-0 flex-1 basis-56 rounded-lg bg-slate-100 transition focus-within:bg-surface-card sm:max-w-md lg:ml-6">
        <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
        <input
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Escape') setText('') }}
          placeholder={t(`search.placeholder.${section}`)}
          aria-label={t(`search.placeholder.${section}`)}
          className="h-8 w-full rounded-lg border border-slate-300 bg-transparent py-1 pl-8 pr-7 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
        />
        {text && (
          <button
            type="button"
            onClick={() => setText('')}
            aria-label={t('search.clear')}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 transition hover:bg-slate-200 hover:text-slate-600"
          >
            <X size={13} />
          </button>
        )}
      </div>

      {filtersApply && (
        <div className="flex flex-wrap items-center gap-1.5">
          <MultiSelectChip
            label={t('search.type')}
            options={TYPE_OPTIONS.map((value) => ({ value, label: t(`issueType.${value}`) }))}
            selected={filters.types}
            onChange={(values) => setTypes(values as IssueType[])}
            width="w-36"
          />
          {statusOptions.length > 0 && (
            <MultiSelectChip
              label={t('search.status')}
              options={statusOptions.map((value) => ({ value, label: t(`status.${value}`) }))}
              selected={filters.statuses.filter((s) => statusOptions.includes(s))}
              onChange={(values) => setStatuses(values as TaskStatus[])}
              width="w-44"
            />
          )}
          <MultiSelectChip
            label={t('search.assignee')}
            options={assigneeOptions}
            selected={filters.assignees}
            onChange={setAssignees}
            width="w-52"
            searchable
          />
        </div>
      )}

      <button
        type="button"
        onClick={clearAll}
        disabled={!anything}
        className="h-8 shrink-0 rounded-lg px-2 text-xs font-semibold text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 disabled:cursor-default disabled:text-slate-300 disabled:hover:bg-transparent"
      >
        {t('search.reset')}
      </button>

    </>
  )
}

interface ChipOption { value: string; label: string }

function MultiSelectChip({ label, options, selected, onChange, width, searchable = false }: {
  label: string
  /** Fixed width class: a long choice is cut short, the row never moves. */
  width: string
  options: ChipOption[]
  selected: string[]
  onChange: (values: string[]) => void
  searchable?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const { t } = useI18n()

  useEffect(() => {
    function onMouseDown(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [])

  const visible = useMemo(() => {
    const q = normalizeSearchText(query)
    return q ? options.filter((o) => normalizeSearchText(o.label).includes(q)) : options
  }, [options, query])

  const first = options.find((o) => o.value === selected[0])
  const summary = selected.length === 0 ? '' : selected.length === 1 ? first?.label ?? '1' : `${first?.label ?? ''} +${selected.length - 1}`

  function toggle(value: string) {
    onChange(selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value])
  }

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={selected.length ? options.filter((o) => selected.includes(o.value)).map((o) => o.label).join(', ') : undefined}
        className={[
          'inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-xs font-semibold transition',
          width,
          selected.length ? 'border-qira-pistachio bg-qira-pistachio-lt text-slate-900' : 'border-slate-200 text-slate-600 hover:bg-slate-100',
        ].join(' ')}
      >
        <span className="shrink-0">{label}{summary ? ':' : ''}</span>
        <span className="min-w-0 flex-1 truncate text-left font-normal">{summary}</span>
        <ChevronDown size={13} className="shrink-0 opacity-60" />
      </button>
      {open && (
        <div className="absolute left-0 top-[calc(100%+4px)] z-50 w-60 rounded-xl border border-slate-200 bg-surface-card p-1 shadow-2xl">
          {searchable && (
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('search.find')}
              className="mb-1 h-8 w-full rounded-lg border border-slate-200 bg-transparent px-2.5 text-sm text-slate-900 outline-none focus:border-qira-pistachio"
            />
          )}
          <div className="max-h-64 overflow-y-auto">
            {visible.map((option) => {
              const on = selected.includes(option.value)
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => toggle(option.value)}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-slate-700 transition hover:bg-slate-50"
                >
                  <span className={['flex h-4 w-4 shrink-0 items-center justify-center rounded border', on ? 'border-qira-pistachio bg-qira-pistachio text-white' : 'border-slate-300'].join(' ')}>
                    {on && <Check size={11} />}
                  </span>
                  <span className="truncate">{option.label}</span>
                </button>
              )
            })}
          </div>
          {/* Always there, so the list never changes height as you tick. */}
          <button
            type="button"
            onClick={() => onChange([])}
            disabled={selected.length === 0}
            className="mt-1 w-full rounded-lg border-t border-slate-100 px-2.5 py-1.5 text-left text-xs font-semibold text-slate-500 hover:bg-slate-50 disabled:cursor-default disabled:text-slate-300 disabled:hover:bg-transparent"
          >
            {t('search.clearChip')}
          </button>
        </div>
      )}
    </div>
  )
}

// ── "Also found in" ─────────────────────────────────────────────────────────

interface HitRow {
  id: string
  status: TaskStatus
  issue_type: IssueType
  assignee_id: string | null
  assignee_ids: string[] | null
  parent_task_id: string | null
}

interface Found {
  counts: Record<SearchSection, number>
  capped: boolean
  mapDiscipline: string | null
}

const HIT_COLUMNS = 'id, status, issue_type, assignee_id, assignee_ids, parent_task_id'

/** `ilike` pattern for one word: wildcards escaped, ё/е and dash kinds left open. */
function ilikeWord(word: string): string {
  return `%${word.replace(/[\\%_]/g, '\\$&').replace(/[её‐‑‒–—―−-]/g, '_')}%`
}

/**
 * Tasks of the project whose live comments hold the phrase or every word.
 * Comments are not loaded with the lists, so this asks the server once per
 * query (RLS keeps it to what the person may read).
 */
async function findCommentTaskIds(projectId: string, text: string): Promise<Set<string>> {
  const query = parseTaskSearch(text)
  if (!query) return new Set()
  const longest = query.words.slice().sort((a, b) => b.length - a.length)[0]
  if (!longest || longest.length < 2) return new Set()
  const { data } = await supabase
    .from('task_comments')
    .select('task_id, body')
    .eq('project_id', projectId)
    .is('archived_at', null)
    .ilike('body', ilikeWord(longest))
    .limit(1000)
  const ids = new Set<string>()
  for (const row of (data ?? []) as { task_id: string; body: string }[]) {
    const body = normalizeSearchText(row.body)
    if (body.includes(query.phrase) || query.words.every((w) => body.includes(w))) ids.add(row.task_id)
  }
  return ids
}

async function fetchRowsByIds(ids: string[]): Promise<HitRow[]> {
  const rows: HitRow[] = []
  for (let from = 0; from < ids.length; from += 100) {
    const { data } = await supabase.from('tasks').select(HIT_COLUMNS).in('id', ids.slice(from, from + 100))
    rows.push(...((data ?? []) as HitRow[]))
  }
  return rows
}

function useFound(section: SearchSection): Found | null {
  const activeProjectId = useStore((s) => s.activeProjectId)
  const { text, filters } = useSectionSearch()
  const setCommentTaskIds = useSearchStore((s) => s.setCommentTaskIds)
  const [found, setFound] = useState<Found | null>(null)
  const requestRef = useRef(0)

  // Filters do not apply to the map, so on the map they must not shape counts
  // of other sections either — the person does not see them there.
  const effectiveFilters = useMemo<SearchFilters>(
    () => (section === 'map' ? { types: [], statuses: [], assignees: [] } : filters),
    [section, filters],
  )

  useEffect(() => {
    const request = ++requestRef.current
    const phrase = text.trim()
    const filtered = hasSearchFilters(effectiveFilters)
    if (!activeProjectId || (!phrase && !filtered)) {
      setFound(null)
      setCommentTaskIds(null)
      return
    }
    const handle = window.setTimeout(async () => {
      const LIMIT = 100
      let rows: HitRow[] = []
      let capped = false

      if (phrase) {
        const [ownHits, comments] = await Promise.all([
          supabase.rpc('search_tasks', { p_query: phrase, p_project_id: activeProjectId, p_include_archived: false, p_limit: LIMIT }),
          findCommentTaskIds(activeProjectId, phrase),
        ])
        if (request !== requestRef.current) return
        setCommentTaskIds(comments)
        const ids = new Set(((ownHits.data ?? []) as { id: string }[]).map((r) => r.id))
        capped = ids.size >= LIMIT
        for (const id of comments) ids.add(id)
        rows = await fetchRowsByIds([...ids])
      } else {
        setCommentTaskIds(null)
        let q = supabase.from('tasks').select(HIT_COLUMNS).eq('project_id', activeProjectId).neq('status', 'deleted')
        if (effectiveFilters.types.length) q = q.in('issue_type', effectiveFilters.types)
        if (effectiveFilters.statuses.length) q = q.in('status', effectiveFilters.statuses)
        const { data } = await q.limit(1000)
        rows = (data ?? []) as HitRow[]
        capped = rows.length >= 1000
      }
      rows = rows.filter((row) => row.status !== 'deleted' && passesSearchFilters(row, effectiveFilters))

      const counts: Record<SearchSection, number> = { backlog: 0, board: 0, map: 0 }
      for (const row of rows) {
        const terminal = row.status === 'cancelled' || row.status === 'archived'
        if (!terminal) counts.backlog += 1
        if (!row.parent_task_id && row.status !== 'archived') counts.board += 1
      }

      // Only this project's sections: the search never reaches into other
      // projects (finding a task of another project is the number field's job).
      let mapDiscipline: string | null = null
      if (phrase) {
        const query = parseTaskSearch(phrase)
        const blocks = await supabase.from('project_map_blocks').select('discipline, title, body').eq('project_id', activeProjectId)
        const matched = ((blocks.data ?? []) as { discipline: string; title: string; body: string }[])
          .filter((b) => matchesMapBlock(b, query))
        counts.map = matched.length
        mapDiscipline = matched[0]?.discipline ?? null
      }
      if (request !== requestRef.current) return
      setFound({ counts, capped, mapDiscipline })
    }, 300)
    return () => window.clearTimeout(handle)
  }, [activeProjectId, text, effectiveFilters, setCommentTaskIds])

  // A new project: the old comment matches mean nothing there.
  useEffect(() => { setCommentTaskIds(null) }, [activeProjectId, setCommentTaskIds])

  return found
}

const SECTION_ORDER: SearchSection[] = ['backlog', 'board', 'map']

function AlsoFound({ section }: { section: SearchSection }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const currentKey = useStore((s) => s.projects.find((p) => p.id === s.activeProjectId)?.key)
  const found = useFound(section)
  if (!found || !currentKey) return null

  const others = SECTION_ORDER.filter((s) => s !== section && found.counts[s] > 0)
  if (others.length === 0) {
    return <p className="pt-1 text-xs text-slate-400">{t('search.nowhereElse')}</p>
  }

  const plus = found.capped ? '+' : ''
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 pt-1 text-xs">
      <span className="text-slate-500">{t('search.alsoFound')}</span>
      {others.map((s) => (
        <button
          key={s}
          type="button"
          onClick={() => {
            const suffix = s === 'map' && found.mapDiscipline ? `?discipline=${encodeURIComponent(found.mapDiscipline)}` : ''
            navigate(`${projectPath(currentKey, s)}${suffix}`)
          }}
          className="rounded-full bg-slate-100 px-2 py-0.5 font-semibold text-slate-700 transition hover:bg-qira-pistachio-lt hover:text-slate-900"
        >
          {t(`search.section.${s}`)} · {found.counts[s]}{s === 'map' ? '' : plus}
        </button>
      ))}
    </div>
  )
}
