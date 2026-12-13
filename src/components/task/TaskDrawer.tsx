import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { TaskDuplicatePanel } from '@/components/common/Duplicates'
import { Archive, Calendar, ChevronDown, ChevronLeft, ChevronRight, CornerUpLeft, Flag, Link2, MessageSquare, Paperclip, Play, Plus, Send, RotateCcw, ShieldAlert, Sparkles, Timer, Trash2, Wand2, X } from 'lucide-react'
import { callLLM, getLLMConfig } from '@/lib/ai'
import type { LLMMessage } from '@/lib/ai'
import { supabase } from '@/lib/supabase'
import { IssueTypeBadge, PriorityBadge } from '@/components/common/IssueBadges'
import { UserAvatar } from '@/components/common/UserAvatar'
import { AttachmentUpload } from './AttachmentUpload'
import { EditPolicyDialog, RevisionDialog, type EditChoice } from './EditPolicyDialogs'
import { OwnerRequestCard } from '@/components/common/OwnerRequests'
import { VoiceCommentary } from './VoiceCommentary'
import { TaskChangeHistory } from './TaskChangeHistory'
import { JiraDescriptionRenderer } from './JiraDescriptionRenderer'
import { FilePurposeContext } from '@/lib/filePurpose'
import { StatusDropdown } from './StatusDropdown'
import { useAuthContext } from '@/auth/AuthContext'
import { useI18n } from '@/lib/i18n'
import { formatDate, formatPerson, parseLabels } from '@/lib/format'
import { calculateAverageCycleTimeHours, formatCycleTime, formatStatusAge } from '@/lib/ops'
import { safeFilename } from '@/lib/attachments'
import { canCreatePrototype, canDeleteAuthoredContent, canEditAuthoredContent, canManageProject } from '@/lib/permissions'
import { activeMentionQuery, extractMentionedIds, mentionLabel } from '@/lib/mentions'
import { MarkdownRenderer } from '@/lib/markdown'
import { MarkdownEditor } from '@/components/common/MarkdownEditor'
import { MultiAssigneePicker } from '@/components/common/MultiAssigneePicker'
import { ShareTaskMenu } from './ShareTaskMenu'
import { PrototypeModal } from './PrototypeModal'
import { placeholderAsPerson, resolveAssigneeFields, taskAssigneeDisplay, taskReporterDisplay } from '@/lib/people'
import { useCurrentProjectKey } from '@/lib/projectRoutes'
import { useStore, type EditPolicy } from '@/store'
import { workStartedSummary } from '@/lib/workStart'
import { checkAppVersion, useAppIsStale } from '@/lib/appVersion'
import { getErrorMessage } from '@/lib/errors'
import { isArchivedStatus, isUniversalTask, type IssuePriority, type IssueType, type Profile, type Task, type TaskComment, type TaskLinkType, type TaskStatus } from '@/types'

const agentBadgeClasses: Record<string, string> = {
  claude: 'bg-indigo-100 text-indigo-700',
  chatgpt: 'bg-emerald-100 text-emerald-700',
  'qira-assistant': 'bg-qira-pistachio-lt text-qira-pistachio-dk',
}

function MetaSection({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  return (
    <div>
      <p className="mb-2 text-xs font-semibold uppercase tracking-[0.12em] text-slate-500">{title}</p>
      {children}
    </div>
  )
}

export function TaskDrawer() {
  const openTaskId = useStore((state) => state.openTaskId)
  const tasks = useStore((state) => state.tasks)
  const epics = useStore((state) => state.epics)
  const sprints = useStore((state) => state.sprints)
  const members = useStore((state) => state.members)
  const placeholders = useStore((state) => state.placeholders)
  const taskLinks = useStore((state) => state.taskLinks)
  const taskLastAiAgent = useStore((state) => state.taskLastAiAgent)
  const taskComments = useStore((state) => state.taskComments)
  const archivedTaskComments = useStore((state) => state.archivedTaskComments)
  const taskActivities = useStore((state) => state.taskActivities)
  const taskFieldChanges = useStore((state) => state.taskFieldChanges)
  const updateTask = useStore((state) => state.updateTask)
  const patchTask = useStore((state) => state.patchTask)
  const deleteTask = useStore((state) => state.deleteTask)
  const requestEntityDeletion = useStore((state) => state.requestEntityDeletion)
  const createSubtask = useStore((state) => state.createSubtask)
  const createTaskComment = useStore((state) => state.createTaskComment)
  const createTaskLink = useStore((state) => state.createTaskLink)
  const setTaskCommentArchived = useStore((state) => state.setTaskCommentArchived)
  const requestStatusChange = useStore((state) => state.requestStatusChange)
  const ownerRequests = useStore((state) => state.ownerRequests)
  const getEditPolicy = useStore((state) => state.getEditPolicy)
  const deleteTaskLink = useStore((state) => state.deleteTaskLink)
  const fetchTaskContext = useStore((state) => state.fetchTaskContext)
  const clearTaskContext = useStore((state) => state.clearTaskContext)
  const logActivityEvent = useStore((state) => state.logActivityEvent)
  const setOpenTaskId = useStore((state) => state.setOpenTaskId)
  const activeProjectRole = useStore((state) => state.activeProjectRole)
  const { profile } = useAuthContext()
  const { locale, t } = useI18n()
  const currentProjectKey = useCurrentProjectKey()
  const [searchParams, setSearchParams] = useSearchParams()
  const urlTaskId = searchParams.get('task')
  // The id the user just dismissed. Closing clears both the store and the URL,
  // and those are two different update sources — if they ever land in separate
  // renders, the "fill an empty one" rule below would see a stale ?task= and
  // reopen what was just closed. This makes that impossible rather than relying
  // on them being batched together.
  const dismissedTaskId = useRef<string | null>(null)

  const [savedFlash, setSavedFlash] = useState(false)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Dedupes the view-logged event against re-renders of the *same* open task
  // (the `task` object's identity changes on every unrelated realtime update).
  const lastViewedTaskIdRef = useRef<string | null>(null)

  // Desktop-only: the meta/settings column can be collapsed to give the
  // description more room. Persisted so the choice sticks across tasks/reloads
  // — mobile ignores this entirely (that layout was already fine).
  const [metaCollapsed, setMetaCollapsed] = useState(() => {
    try {
      return localStorage.getItem('nojira:task-meta-collapsed') === '1'
    } catch {
      return false
    }
  })

  function toggleMetaCollapsed() {
    setMetaCollapsed((current) => {
      const next = !current
      try {
        localStorage.setItem('nojira:task-meta-collapsed', next ? '1' : '0')
      } catch {
        // ignore — localStorage unavailable
      }
      return next
    })
  }

  const flashSaved = useCallback(() => {
    setSavedFlash(true)
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    savedTimerRef.current = setTimeout(() => setSavedFlash(false), 1800)
  }, [])

  const task = useMemo(
    () => tasks.find((item) => item.id === openTaskId),
    [tasks, openTaskId]
  )

  const subtasks = useMemo(
    () => tasks
      .filter((item) => item.parent_task_id === openTaskId)
      .sort((left, right) => left.position - right.position),
    [tasks, openTaskId]
  )

  // Full chain of parents, root first (grandparent › parent). Stops at a
  // parent that isn't loaded and guards against cycles.
  const ancestorTasks = useMemo(() => {
    const chain: typeof tasks = []
    const seen = new Set<string>()
    let parentId = task?.parent_task_id ?? null
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      const parent = tasks.find((item) => item.id === parentId)
      if (!parent) break
      chain.unshift(parent)
      parentId = parent.parent_task_id
    }
    return chain
  }, [tasks, task])

  const [draftTitle, setDraftTitle] = useState('')
  const [draftDescription, setDraftDescription] = useState('')
  const [editDescription, setEditDescription] = useState(false)
  const [draftLabels, setDraftLabels] = useState('')
  const [subtaskTitle, setSubtaskTitle] = useState('')
  const [commentBody, setCommentBody] = useState('')
  // The comment being answered: its author is notified ("replied to your comment").
  const [replyTo, setReplyTo] = useState<TaskComment | null>(null)
  const [commentArchiveOpen, setCommentArchiveOpen] = useState(false)
  // Stage 4a: asking before a started task's text is saved.
  const [editPrompt, setEditPrompt] = useState<{ policy: EditPolicy; resolve: (choice: EditChoice) => void } | null>(null)
  const [revisionDraft, setRevisionDraft] = useState<{ title: string; description: string } | null>(null)
  const editPromptOpen = useRef(false)
  const [commentArchiveBusy, setCommentArchiveBusy] = useState<string | null>(null)
  const [commentArchiveError, setCommentArchiveError] = useState<string | null>(null)
  // An outdated tab must not archive or restore: same rule as attachments.
  const appIsStale = useAppIsStale()

  // Who took a comment out of the working area: the AI agent by name, else the
  // project member. archived_by has no foreign key to embed, so it is resolved
  // against the members already loaded.
  function archiverLabel(comment: { archived_by?: string | null; archived_by_agent?: string | null }) {
    const agent = comment.archived_by_agent
    if (agent === 'claude') return 'Claude'
    if (agent === 'chatgpt') return 'ChatGPT'
    const person = members.find((member) => member.id === comment.archived_by) ?? null
    const name = person ? formatPerson(person) : '—'
    return agent === 'qira-assistant' ? `${name} (${t('comments.viaAssistant')})` : name
  }

  async function changeCommentArchived(commentId: string, archived: boolean) {
    setCommentArchiveError(null)
    if (appIsStale || (await checkAppVersion())) {
      setCommentArchiveError(t('comments.staleApp'))
      return
    }
    setCommentArchiveBusy(commentId)
    try {
      await setTaskCommentArchived(commentId, archived)
    } catch (err) {
      setCommentArchiveError(getErrorMessage(err))
    } finally {
      setCommentArchiveBusy(null)
    }
  }
  const [commentFiles, setCommentFiles] = useState<File[]>([])
  const [commentUploading, setCommentUploading] = useState(false)
  const [deleteRequestSending, setDeleteRequestSending] = useState(false)
  const commentFileRef = useRef<HTMLInputElement>(null)
  const commentRef = useRef<HTMLTextAreaElement>(null)
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null)
  const [linkType, setLinkType] = useState<TaskLinkType>('blocks')
  const [linkedTaskId, setLinkedTaskId] = useState('')
  const [saving, setSaving] = useState(false)
  const [prototypeOpen, setPrototypeOpen] = useState(false)

  const relatedLinks = useMemo(
    () => taskLinks.filter((link) => link.source_task_id === openTaskId || link.target_task_id === openTaskId),
    [openTaskId, taskLinks]
  )

  const linkableTasks = useMemo(
    () => tasks.filter((item) => item.id !== openTaskId && !item.parent_task_id).sort((left, right) => left.title.localeCompare(right.title)),
    [openTaskId, tasks]
  )

  // Candidates for "make this a subtask of…" — anything except itself and its
  // own direct children (picking a child as your own parent would be a cycle).
  const potentialParents = useMemo(() => {
    const directChildIds = new Set(tasks.filter((item) => item.parent_task_id === openTaskId).map((item) => item.id))
    return tasks
      .filter((item) => item.id !== openTaskId && !directChildIds.has(item.id))
      .sort((left, right) => left.title.localeCompare(right.title))
  }, [openTaskId, tasks])

  const cycleTime = useMemo(
    () => formatCycleTime(locale, calculateAverageCycleTimeHours([task ?? undefined].filter(Boolean) as Task[])),
    [locale, task]
  )

  useEffect(() => {
    if (!task) {
      clearTaskContext()
      return
    }

    setDraftTitle(task.title)
    setDraftDescription(task.description)
    setEditDescription(false)
    setDraftLabels(task.labels.join(', '))
    setSubtaskTitle('')
    setCommentBody('')
    setCommentFiles([])
    setReplyTo(null)
    setLinkType('blocks')
    setLinkedTaskId('')
    setPrototypeOpen(false)
    void fetchTaskContext(task.id)

    if (lastViewedTaskIdRef.current !== task.id) {
      lastViewedTaskIdRef.current = task.id
      void logActivityEvent('view_task', { taskId: task.id, detail: task.title })
    }
  }, [task, fetchTaskContext, clearTaskContext, logActivityEvent])

  // ── Keeping ?task=<id> and the open task in step ────────────────────────────
  //
  // This used to be a mount-only read of the URL plus a mirror that deleted the
  // parameter whenever openTaskId was null. That broke every shared link that
  // pointed at a task OUTSIDE the project you already had open: the drawer
  // adopted the id from the URL, then GlobalLayout resolved the project key and
  // called setActiveProjectId, which clears openTaskId along with the rest of
  // the previous project's state — and the mirror then stripped ?task= from the
  // address, so even a refresh could not recover it. A link into the project
  // you were already in worked, which is why it looked random.
  //
  // So: an OPEN task owns the URL, and the URL fills an EMPTY one. The second
  // rule is what makes a deep link survive the project switch, because it fires
  // again the moment that switch nulls the id.
  useEffect(() => {
    if (openTaskId && openTaskId !== urlTaskId) {
      const next = new URLSearchParams(searchParams)
      next.set('task', openTaskId)
      setSearchParams(next, { replace: true })
    }
  }, [openTaskId, urlTaskId, searchParams, setSearchParams])

  useEffect(() => {
    if (!openTaskId && urlTaskId && urlTaskId !== dismissedTaskId.current) setOpenTaskId(urlTaskId)
  }, [openTaskId, urlTaskId, setOpenTaskId])

  // Escape closes it. The designer's complaint was that the panel is hard to
  // get out of: on desktop there is no backdrop to click (that is deliberate —
  // the list behind stays clickable so you can jump between issues), which left
  // one small X as the only way out. handleClose persists drafts first, so this
  // cannot lose an edit in progress.
  //
  // Guarded on the things that own Escape first: the prototype modal and the
  // mention popup each sit on top of this and should take the key themselves.
  useEffect(() => {
    if (!openTaskId || prototypeOpen || mention) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      void handleClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  if (!task) return null

  const currentTask = task
  const workStarted = workStartedSummary(currentTask, members, locale)
  const hasRichDescription = Boolean(currentTask.jira_description_adf)
  const selectedSprint = currentTask.sprint_id
    ? (sprints.find((sprint) => sprint.id === currentTask.sprint_id) ?? null)
    : null
  const availableSprints = selectedSprint
    ? sprints
    : sprints.filter((sprint) => !currentTask.epic_id || sprint.epic_id === currentTask.epic_id)
  const effectiveEpicId = selectedSprint ? (selectedSprint.epic_id ?? '') : (currentTask.epic_id ?? '')
  const pathEpic = (effectiveEpicId && epics.find((epic) => epic.id === effectiveEpicId))
    || (currentTask.epic_id ? epics.find((epic) => epic.id === currentTask.epic_id) : undefined)
    || null

  const isDirty =
    draftTitle.trim() !== currentTask.title ||
    draftDescription !== currentTask.description ||
    parseLabels(draftLabels).join('|') !== currentTask.labels.join('|')

  async function quickUpdate(fields: Partial<Task>) {
    await updateTask(currentTask.id, fields)
    flashSaved()
  }

  async function persistDrafts() {
    // One question at a time: a blur while the window is open must not ask again.
    if (editPromptOpen.current) return
    const nextFields: Partial<Task> = {}

    if (draftTitle.trim() && draftTitle.trim() !== currentTask.title) nextFields.title = draftTitle.trim()
    if (draftDescription !== currentTask.description) nextFields.description = draftDescription

    // A started task's text: the owner chooses in place or a new revision;
    // anyone else is told why not and offered a revision. The database
    // enforces the same policy whatever the app does.
    if ((nextFields.title !== undefined || nextFields.description !== undefined) && currentTask.work_started_at) {
      let policy: EditPolicy | null = null
      try {
        policy = await getEditPolicy(currentTask.id)
      } catch {
        policy = null
      }
      if (policy?.work_started) {
        editPromptOpen.current = true
        const choice = await new Promise<EditChoice>((resolve) => setEditPrompt({ policy: policy as EditPolicy, resolve }))
        setEditPrompt(null)
        editPromptOpen.current = false
        if (choice !== 'in_place') {
          const draft = { title: draftTitle.trim() || currentTask.title, description: draftDescription }
          delete nextFields.title
          delete nextFields.description
          setDraftTitle(currentTask.title)
          setDraftDescription(currentTask.description)
          if (choice === 'revision') setRevisionDraft(draft)
        }
      }
    }

    const parsedLabels = parseLabels(draftLabels)
    if (parsedLabels.join('|') !== currentTask.labels.join('|')) nextFields.labels = parsedLabels

    if (Object.keys(nextFields).length) {
      await updateTask(currentTask.id, nextFields)
      flashSaved()
    }
  }

  async function handleSave() {
    setSaving(true)
    try {
      await persistDrafts()
    } finally {
      setSaving(false)
    }
  }

  function dropTaskParam(taskId: string | null) {
    dismissedTaskId.current = taskId
    const next = new URLSearchParams(searchParams)
    next.delete('task')
    setSearchParams(next, { replace: true })
  }

  async function handleClose() {
    await persistDrafts()
    clearTaskContext()
    setOpenTaskId(null)
    // Must clear the URL too: the rule above reopens whatever ?task= still
    // names as soon as openTaskId goes null.
    dropTaskParam(currentTask.id)
  }

  async function handleDelete() {
    if (!window.confirm(t('task.deleteConfirm', { title: currentTask.title }))) return
    clearTaskContext()
    setOpenTaskId(null)
    dropTaskParam(currentTask.id)
    await deleteTask(currentTask.id)
  }

  async function handleRequestDelete() {
    setDeleteRequestSending(true)
    try {
      await requestEntityDeletion('task', currentTask.id, `${currentTask.key} — ${currentTask.title}`)
    } finally {
      setDeleteRequestSending(false)
    }
  }

  async function handleCreateSubtask() {
    if (!subtaskTitle.trim()) return
    await createSubtask(currentTask.id, subtaskTitle)
    setSubtaskTitle('')
  }

  async function handleAddComment() {
    if (!commentBody.trim() && commentFiles.length === 0) return
    setCommentUploading(true)
    try {
      const uploadedPaths: string[] = []
      for (const file of commentFiles) {
        const safeName = safeFilename(file.name)
        const path = `${currentTask.project_id}/${currentTask.id}/comments/${profile?.id ?? 'unknown'}/${Date.now()}-${safeName}`
        const { error } = await supabase.storage.from('attachments').upload(path, file, { upsert: false })
        if (!error) uploadedPaths.push(path)
      }
      const mentionedIds = extractMentionedIds(commentBody, members)
      await createTaskComment(currentTask.id, commentBody, uploadedPaths, mentionedIds, replyTo?.id ?? null)
      setCommentBody('')
      setReplyTo(null)
      setCommentFiles([])
      setMention(null)
    } finally {
      setCommentUploading(false)
    }
  }

  function handleCommentChange(event: ChangeEvent<HTMLTextAreaElement>) {
    const value = event.target.value
    setCommentBody(value)
    const caret = event.target.selectionStart ?? value.length
    const found = activeMentionQuery(value.slice(0, caret))
    setMention(found ? { start: found.start, end: caret, query: found.query } : null)
  }

  function insertMention(member: Profile) {
    if (!mention) return
    const label = mentionLabel(member)
    const next = `${commentBody.slice(0, mention.start)}@${label} ${commentBody.slice(mention.end)}`
    setCommentBody(next)
    setMention(null)
    const pos = mention.start + label.length + 2
    requestAnimationFrame(() => {
      const el = commentRef.current
      if (el) { el.focus(); el.setSelectionRange(pos, pos) }
    })
  }

  function startReply(comment: TaskComment) {
    setReplyTo(comment)
    requestAnimationFrame(() => {
      const el = commentRef.current
      if (el) { el.focus(); el.scrollIntoView({ block: 'center', behavior: 'smooth' }) }
    })
  }

  function jumpToComment(commentId: string) {
    const el = document.getElementById(`comment-${commentId}`)
    if (!el) return
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    el.classList.add('ring-2', 'ring-qira-pistachio')
    window.setTimeout(() => el.classList.remove('ring-2', 'ring-qira-pistachio'), 1600)
  }

  function handleCommentFileInput(event: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? [])
    setCommentFiles((prev) => [...prev, ...picked])
    event.target.value = ''
  }

  async function handleAddLink() {
    if (!linkedTaskId) return
    await createTaskLink(currentTask.id, linkedTaskId, linkType)
    setLinkedTaskId('')
  }

  async function handleAiSuggestDescription(currentText: string): Promise<string | null> {
    if (!getLLMConfig().apiKey) return null
    const assigneeName = assigneeDisplay?.person?.full_name || assigneeDisplay?.person?.email || null
    const messages: LLMMessage[] = [
      {
        role: 'system',
        content: 'You are an assistant helping software teams write clear, actionable task descriptions. Your job is to SUPPLEMENT (not replace) an existing description with 1–3 concise sentences: add missing acceptance criteria, clarify scope, or note edge cases. Write in the same language as the task title and existing description. Output only the supplemental text — no preamble, no labels.',
      },
      {
        role: 'user',
        content: `Task: ${currentTask.title}\nAssignee: ${assigneeName ?? 'unassigned'}\nCurrent description:\n${currentText || '(empty)'}\n\nWrite a brief, useful supplement.`,
      },
    ]
    const result = await callLLM(messages, { maxTokens: 250 })
    if (result.error || !result.content) return null
    return result.content
  }

  function getLinkText(type: TaskLinkType, isIncoming: boolean) {
    if (type === 'blocks') return t(isIncoming ? 'task.link.blockedBy' : 'task.link.blocks')
    if (type === 'duplicates') return t(isIncoming ? 'task.link.duplicatedBy' : 'task.link.duplicates')
    if (type === 'supersedes') return t(isIncoming ? 'task.link.supersededBy' : 'task.link.supersedes')
    return t('task.link.relates_to')
  }

  const isSuperAdmin = profile?.role === 'admin'
  const canDelete = isSuperAdmin
  const canPrototype = canCreatePrototype(activeProjectRole, isSuperAdmin)
  // Universal tasks (2+ assignees): only admins/managers may change the status.
  const canManage = canManageProject(activeProjectRole, isSuperAdmin)
  const statusLocked = isUniversalTask(currentTask) && !canManage
  const canEditTitle = canEditAuthoredContent(activeProjectRole, isSuperAdmin, profile?.id, currentTask.reporter_id)
  const currentAssigneeIds = currentTask.assignee_ids?.length
    ? currentTask.assignee_ids
    : (currentTask.assignee_id
        ? [currentTask.assignee_id]
        : currentTask.assignee_placeholder_id ? [currentTask.assignee_placeholder_id] : [])

  // "Take into work" — the one-click path out of To do, shown only while the
  // task is still in To do. The assignee owns it; a manager can start it on
  // anyone's behalf; and an unclaimed task can be picked up by any project
  // member other than a viewer (the DB's auto_assign_on_start trigger then
  // makes them the assignee). It is a shortcut for the status dropdown that
  // was always there, not a new permission — the same RLS update applies.
  const isAssignee = Boolean(profile?.id && currentAssigneeIds.includes(profile.id))
  const isUnclaimed = currentAssigneeIds.length === 0
  const isProjectContributor = Boolean(activeProjectRole && activeProjectRole !== 'viewer')
  const showStartWork = currentTask.status === 'todo'
  const canStartWork = !statusLocked && (isAssignee || canManage || (isUnclaimed && isProjectContributor))
  const startWorkHint = canStartWork
    ? t('task.startWork')
    : statusLocked ? t('task.statusLocked') : t('task.startWorkDenied')

  function handleAssigneesChange(ids: string[]) {
    void quickUpdate(resolveAssigneeFields(ids, members, placeholders))
  }

  const mentionCandidates = mention
    ? members
        .filter((member) => mentionLabel(member).toLowerCase().includes(mention.query.toLowerCase()))
        .slice(0, 6)
    : []

  // Assignee/reporter may be a real profile or an imported Jira placeholder.
  const assigneeDisplay = taskAssigneeDisplay(currentTask, placeholders)
  const reporterDisplay = taskReporterDisplay(currentTask, placeholders)
  const reporterValue = currentTask.reporter_id ?? (currentTask.reporter_placeholder_id ? `placeholder:${currentTask.reporter_placeholder_id}` : '')

  function personFields(value: string, kind: 'assignee' | 'reporter'): Partial<Task> {
    const real = value && !value.startsWith('placeholder:') ? value : null
    const placeholder = value.startsWith('placeholder:') ? value.slice('placeholder:'.length) : null
    return kind === 'assignee'
      ? { assignee_id: real, assignee_placeholder_id: placeholder }
      : { reporter_id: real, reporter_placeholder_id: placeholder }
  }

  return (
    <FilePurposeContext.Provider value={isArchivedStatus(currentTask.status) ? 'archive' : 'view'}>
      {/* Dimming backdrop only on small screens; on desktop the drawer is a side
          panel that leaves the backlog list visible and clickable for fast
          switching between issues (Jira-style). */}
      <div className="fixed inset-0 z-[60] bg-slate-950/25 lg:hidden" onClick={handleClose} />

      {/* Stops above the mobile tab bar (which sits at z-[75]) so the bar stays
          visible and usable while a task is open; full height from lg up, where
          there is no tab bar. */}
      <aside className="fixed bottom-[var(--qira-mobile-nav-h)] right-0 top-0 z-[70] flex w-full flex-col overflow-hidden border-l border-slate-200 bg-surface-card shadow-2xl lg:bottom-0 lg:max-w-[760px]">
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-3 py-3 sm:px-6 sm:py-4">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            {/* The drawer covers the whole screen on mobile, hiding the bottom
                nav — this is the conventional top-left "back" spot so leaving
                doesn't depend on spotting the X among the action icons. */}
            <button
              type="button"
              onClick={handleClose}
              aria-label={t('common.close')}
              className="-ml-1.5 inline-flex shrink-0 items-center justify-center rounded-xl p-2 text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 lg:hidden"
            >
              <ChevronLeft size={22} />
            </button>
            <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold uppercase tracking-[0.12em] text-slate-600">
              {currentTask.key}
            </span>
            <span className="shrink-0"><IssueTypeBadge type={currentTask.issue_type} /></span>
            <span className="hidden shrink-0 sm:inline-flex"><PriorityBadge priority={currentTask.priority} /></span>
          </div>

          {/* Action group is shrink-0 so Save + Close stay on-screen on phones */}
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {savedFlash && !isDirty && (
              <span className="hidden items-center gap-1 text-sm font-medium text-emerald-600 sm:flex">
                ✓ {t('common.saved')}
              </span>
            )}
            {isDirty && (
              <button
                type="button"
                onClick={handleSave}
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-xl bg-qira-pistachio px-3 py-2 text-sm font-semibold text-white transition hover:bg-qira-pistachio-dk disabled:opacity-60"
              >
                {saving ? '…' : t('common.save')}
              </button>
            )}
            {showStartWork && (
              <button
                type="button"
                onClick={() => { if (canStartWork) void requestStatusChange(currentTask.id, 'in_progress', () => quickUpdate({ status: 'in_progress' })) }}
                disabled={!canStartWork}
                title={startWorkHint}
                aria-label={t('task.startWork')}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-qira-pistachio px-2.5 py-2 text-xs font-bold uppercase tracking-wide text-white transition hover:bg-qira-pistachio-dk disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400"
              >
                <Play size={15} />
                <span className="hidden sm:inline">{t('task.startWork')}</span>
              </button>
            )}
            {canPrototype && (
              <button
                type="button"
                onClick={() => setPrototypeOpen(true)}
                title={t('prototype.button')}
                aria-label={t('prototype.button')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-qira-pistachio px-2.5 py-2 text-sm font-semibold text-qira-pistachio-dk transition hover:bg-qira-pistachio-lt"
              >
                <Wand2 size={15} />
                <span className="hidden sm:inline">{t('prototype.button')}</span>
              </button>
            )}
            <ShareTaskMenu task={currentTask} projectKey={currentProjectKey} />
            {canDelete ? (
              <button
                type="button"
                onClick={handleDelete}
                aria-label={t('common.delete')}
                className="rounded-xl p-2 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"
              >
                <Trash2 size={18} />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleRequestDelete()}
                disabled={deleteRequestSending}
                title={t('task.requestDelete')}
                aria-label={t('task.requestDelete')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-2.5 py-2 text-sm font-semibold text-slate-600 transition hover:bg-slate-100 disabled:opacity-60"
              >
                <ShieldAlert size={15} />
                <span className="hidden sm:inline">{deleteRequestSending ? t('backlog.deletionRequestSending') : t('task.requestDelete')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleClose}
              aria-label={t('common.close')}
              title={`${t('common.close')} (Esc)`}
              className="rounded-xl border border-slate-200 p-2 text-slate-500 transition hover:border-slate-300 hover:bg-slate-100 hover:text-slate-900"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className={[
          'flex min-h-0 flex-1 flex-col gap-0 overflow-y-auto lg:grid lg:overflow-hidden',
          metaCollapsed ? 'lg:grid-cols-[1fr_44px]' : 'lg:grid-cols-[1.6fr_0.9fr]',
        ].join(' ')}>
          <div className="p-5 sm:p-6 lg:min-h-0 lg:overflow-y-auto">
            {/* Where this task lives: stage (epic) › sprint › parent chain › key. */}
            <nav
              aria-label={t('task.path')}
              className="mb-2 flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs font-medium text-slate-500"
            >
              {pathEpic && (
                <>
                  <span className="inline-flex max-w-full items-center gap-1 truncate" title={`${t('task.epic')}: ${pathEpic.title}`}>
                    <Flag size={12} className="shrink-0" />
                    <span className="truncate">{pathEpic.title}</span>
                  </span>
                  <ChevronRight size={12} className="shrink-0 text-slate-400" />
                </>
              )}
              {selectedSprint && (
                <>
                  <span className="max-w-full truncate" title={`${t('task.sprint')}: ${selectedSprint.name}`}>{selectedSprint.name}</span>
                  <ChevronRight size={12} className="shrink-0 text-slate-400" />
                </>
              )}
              {ancestorTasks.map((ancestor) => (
                <span key={ancestor.id} className="inline-flex max-w-full items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setOpenTaskId(ancestor.id)}
                    title={`${t('task.parentIssue')}: ${ancestor.key} — ${ancestor.title}`}
                    className="max-w-full truncate rounded text-left transition hover:text-slate-900 hover:underline"
                  >
                    <span className="font-semibold">{ancestor.key}</span> {ancestor.title}
                  </button>
                  <ChevronRight size={12} className="shrink-0 text-slate-400" />
                </span>
              ))}
              <span className="font-semibold text-slate-700">{currentTask.key}</span>
            </nav>

            {/* Mobile/tablet: unchanged single-line input. */}
            <input
              value={draftTitle}
              onChange={(event) => setDraftTitle(event.target.value)}
              onBlur={persistDrafts}
              disabled={!canEditTitle}
              className="w-full border-none px-0 text-2xl font-semibold leading-tight text-slate-900 outline-none disabled:cursor-default sm:text-[30px] lg:hidden"
            />
            {/* Desktop: smaller + wraps across up to two lines instead of being
                cut off — long titles didn't fit on one line at this width. */}
            <textarea
              value={draftTitle}
              onChange={(event) => setDraftTitle(event.target.value)}
              onBlur={persistDrafts}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  event.currentTarget.blur()
                }
              }}
              disabled={!canEditTitle}
              rows={2}
              className="hidden w-full resize-none border-none px-0 text-xl font-semibold leading-tight text-slate-900 outline-none disabled:cursor-default lg:block"
            />

            {workStarted && (
              <p className="mt-2 rounded-xl bg-qira-pistachio-lt/50 px-3 py-2 text-sm text-slate-700">
                {workStarted.signal === 'done_status' ? (
                  <><span className="font-semibold">{t('work.closedLabel')}:</span> {workStarted.when} <span className="text-slate-500">· {t('work.signal.done_status')}</span></>
                ) : (
                  <>
                    <span className="font-semibold">{t('work.startedLabel')}:</span> {workStarted.who}, {workStarted.when}
                    {workStarted.note ? <> — „{workStarted.note}“</> : <span className="text-slate-500"> · {t(`work.signal.${workStarted.signal}`)}</span>}
                  </>
                )}
              </p>
            )}

            <TaskDuplicatePanel task={currentTask} />

            {ownerRequests.filter((request) => request.task_id === currentTask.id).map((request) => (
              <div key={request.id} className="mt-3">
                <OwnerRequestCard request={request} />
              </div>
            ))}

            <VoiceCommentary attachments={currentTask.attachments} taskId={currentTask.id} />

            <div className="mt-6">
              <AttachmentUpload
                pathPrefix={`${currentTask.project_id}/${currentTask.id}`}
                currentUserId={profile?.id ?? null}
                attachments={currentTask.attachments}
                canDelete={(authorId) => canDeleteAuthoredContent(activeProjectRole, isSuperAdmin, profile?.id ?? null, authorId, currentTask.status)}
                onAttachmentsChange={(paths) => updateTask(currentTask.id, { attachments: paths })}
                archivedAttachments={currentTask.archived_attachments ?? []}
                onArchiveChange={(live, archived) => patchTask(currentTask.id, { attachments: live, archived_attachments: archived })}
              />
            </div>

            <div className="mt-6 rounded-2xl border border-slate-200 bg-surface-card p-4">
              <div className="mb-2 flex items-center justify-between gap-3">
                <p className="text-xs font-semibold uppercase tracking-[0.12em] text-slate-500">{t('task.description')}</p>
                {hasRichDescription && (
                  <button
                    type="button"
                    onClick={() => setEditDescription((v) => !v)}
                    className="text-xs font-medium text-qira-pistachio transition hover:text-qira-pistachio-dk"
                  >
                    {editDescription ? t('task.jira.viewRich') : t('task.jira.editAsText')}
                  </button>
                )}
              </div>
              {hasRichDescription && !editDescription ? (
                <JiraDescriptionRenderer
                  adf={currentTask.jira_description_adf as NonNullable<Task['jira_description_adf']>}
                  attachments={currentTask.attachments}
                />
              ) : (
                <MarkdownEditor
                  value={draftDescription}
                  onChange={setDraftDescription}
                  onBlur={persistDrafts}
                  rows={10}
                  placeholder={t('task.emptyDescription')}
                  members={members}
                  onAiSuggest={handleAiSuggestDescription}
                />
              )}
            </div>

            <TaskChangeHistory changes={taskFieldChanges} />

            {/* Already shown in the (collapsible) meta panel — kept here too,
                but out of the way below the description, not competing with it
                for the reader's first glance. */}
            <div className="mt-6 grid gap-6 sm:grid-cols-2">
              <div className="rounded-2xl bg-slate-50 p-4">
                <p className="mb-2 text-sm font-semibold text-slate-900">{t('task.reporter')}</p>
                <div className="flex items-center gap-3">
                  <UserAvatar profile={reporterDisplay?.person} size={34} muted={!reporterDisplay} />
                  <div>
                    <p className="text-sm font-medium text-slate-900">
                      {reporterDisplay?.person.full_name || reporterDisplay?.person.email || '—'}
                    </p>
                    <p className="text-xs text-slate-500">
                      {reporterDisplay?.imported ? t('people.fromJira') : t('task.reporter')}
                    </p>
                  </div>
                </div>
              </div>

              <div className="rounded-2xl bg-slate-50 p-4">
                <p className="mb-2 text-sm font-semibold text-slate-900">{t('task.dueDate')}</p>
                <div className="flex items-center gap-2 text-sm text-slate-600">
                  <Calendar size={16} />
                  {formatDate(locale, currentTask.due_date)}
                </div>
              </div>
            </div>

            <div className="mt-6 rounded-2xl border border-slate-200 bg-surface-card p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold text-slate-900">{t('task.subtasks')}</p>
                  <p className="text-xs text-slate-500">{t('task.subtasksHint')}</p>
                </div>
              </div>

              <div className="mt-4 flex gap-3">
                <input
                  value={subtaskTitle}
                  onChange={(event) => setSubtaskTitle(event.target.value)}
                  placeholder={t('task.subtaskPlaceholder')}
                  className="flex-1 rounded-2xl border border-slate-200 px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                />
                <button
                  type="button"
                  onClick={handleCreateSubtask}
                  disabled={!subtaskTitle.trim()}
                  className="inline-flex items-center gap-2 rounded-2xl bg-qira-pistachio px-4 py-3 text-sm font-semibold text-white transition hover:bg-qira-pistachio-dk disabled:opacity-60"
                >
                  <Plus size={16} />
                  {t('task.createSubtask')}
                </button>
              </div>

              <div className="mt-4 space-y-3">
                {subtasks.length === 0 ? (
                  <p className="rounded-2xl bg-slate-50 px-4 py-4 text-sm text-slate-500">{t('task.noSubtasks')}</p>
                ) : (
                  subtasks.map((subtask) => (
                    <button
                      key={subtask.id}
                      type="button"
                      onClick={() => setOpenTaskId(subtask.id)}
                      className="flex w-full items-start justify-between rounded-2xl bg-slate-50 px-4 py-3 text-left transition hover:bg-slate-100"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <IssueTypeBadge type={subtask.issue_type} />
                          <span className="text-xs font-semibold uppercase tracking-[0.12em] text-slate-400">{subtask.key}</span>
                        </div>
                        <p className="mt-2 truncate text-sm font-semibold text-slate-900">{subtask.title}</p>
                      </div>
                      <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600">
                        {t(`status.${subtask.status}`)}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>

            <div className="mt-6 rounded-2xl border border-slate-200 bg-surface-card p-4">
              <div className="flex items-center gap-2">
                <MessageSquare size={16} className="text-slate-500" />
                <p className="text-sm font-semibold text-slate-900">{t('task.comments')}</p>
              </div>

              <div className="relative mt-4 rounded-2xl bg-slate-50 p-3">
                {replyTo && (
                  <div className="mb-2 flex items-start gap-2 rounded-xl border-l-4 border-qira-pistachio bg-surface-card px-3 py-2 text-xs text-slate-600">
                    <CornerUpLeft size={13} className="mt-0.5 shrink-0 text-qira-pistachio-dk" />
                    <p className="min-w-0 flex-1">
                      <span className="font-semibold text-slate-800">{t('comments.replyingTo', { name: formatPerson(replyTo.author) || '—' })}</span>
                      <span className="block truncate text-slate-500">{replyTo.body.replace(/\s+/g, ' ').slice(0, 160)}</span>
                    </p>
                    <button
                      type="button"
                      onClick={() => setReplyTo(null)}
                      className="shrink-0 rounded-lg p-1 text-slate-400 transition hover:bg-slate-50 hover:text-slate-700"
                      title={t('comments.cancelReply')}
                      aria-label={t('comments.cancelReply')}
                    >
                      <X size={12} />
                    </button>
                  </div>
                )}
                <textarea
                  ref={commentRef}
                  value={commentBody}
                  onChange={handleCommentChange}
                  onKeyDown={(event) => { if (event.key === 'Escape') setMention(null) }}
                  rows={3}
                  placeholder={t('task.commentPlaceholder')}
                  className="w-full resize-none bg-transparent text-sm text-slate-900 outline-none"
                />
                {mention && mentionCandidates.length > 0 && (
                  <div className="absolute left-3 top-[3.25rem] z-10 w-64 overflow-hidden rounded-xl border border-slate-200 bg-surface-card shadow-lg">
                    {mentionCandidates.map((member) => (
                      <button
                        key={member.id}
                        type="button"
                        onMouseDown={(event) => { event.preventDefault(); insertMention(member) }}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-slate-700 transition hover:bg-slate-50"
                      >
                        <UserAvatar profile={member} size={22} muted={false} />
                        <span className="truncate">{mentionLabel(member)}</span>
                      </button>
                    ))}
                  </div>
                )}
                {commentFiles.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {commentFiles.map((file, idx) => (
                      <span key={idx} className="inline-flex items-center gap-1 rounded-full bg-surface-card border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700">
                        {file.name}
                        <button
                          type="button"
                          onClick={() => setCommentFiles((prev) => prev.filter((_, i) => i !== idx))}
                          className="ml-0.5 text-slate-400 hover:text-slate-700"
                        >
                          <X size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="mt-3 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => commentFileRef.current?.click()}
                    className="flex items-center gap-1.5 rounded-xl p-2 text-slate-400 transition hover:bg-surface-card hover:text-slate-600"
                    title={t('task.attachments')}
                  >
                    <Paperclip size={16} />
                  </button>
                  <input
                    ref={commentFileRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={handleCommentFileInput}
                  />
                  <button
                    type="button"
                    onClick={() => void handleAddComment()}
                    disabled={(!commentBody.trim() && commentFiles.length === 0) || commentUploading}
                    className="inline-flex items-center gap-2 rounded-2xl bg-qira-pistachio px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-qira-pistachio-dk disabled:opacity-60"
                  >
                    <Send size={15} />
                    {commentUploading ? '…' : t('task.addComment')}
                  </button>
                </div>
              </div>

              <div className="mt-4 space-y-4">
                {taskComments.length === 0 ? (
                  <p className="rounded-2xl bg-slate-50 px-4 py-4 text-sm text-slate-500">{t('task.noComments')}</p>
                ) : (
                  taskComments.map((comment) => {
                    const canDeleteComment = canDeleteAuthoredContent(
                      activeProjectRole,
                      isSuperAdmin,
                      profile?.id,
                      comment.author_id,
                      currentTask.status
                    )

                    const repliedTo = comment.reply_to_comment_id
                      ? [...taskComments, ...archivedTaskComments].find((item) => item.id === comment.reply_to_comment_id) ?? null
                      : null

                    return (
                    <div key={comment.id} id={`comment-${comment.id}`} className="rounded-2xl bg-slate-50 p-4 transition">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <UserAvatar profile={comment.author} size={32} muted={!comment.author} />
                          <div className="min-w-0">
                            <p className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-slate-900">
                              <span className="truncate">{formatPerson(comment.author) || '—'}</span>
                              {comment.author?.is_agent && (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-violet-50 px-2 py-0.5 text-[11px] font-semibold text-violet-700">
                                  <Sparkles size={11} />
                                  {t('comments.agentBadge')}
                                </span>
                              )}
                            </p>
                            <p className="text-xs text-slate-500">{formatDate(locale, comment.created_at)}</p>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => startReply(comment)}
                          className="inline-flex items-center gap-1 rounded-xl px-2 py-1.5 text-xs font-semibold text-slate-500 transition hover:bg-surface-card hover:text-slate-800"
                          title={t('comments.reply')}
                        >
                          <CornerUpLeft size={14} />
                          <span className="hidden sm:inline">{t('comments.reply')}</span>
                        </button>
                        {canDeleteComment && (
                          <button
                            type="button"
                            onClick={() => void changeCommentArchived(comment.id, true)}
                            disabled={appIsStale || commentArchiveBusy === comment.id}
                            className="rounded-xl p-2 text-slate-400 transition hover:bg-surface-card hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
                            title={appIsStale ? t('comments.staleApp') : t('comments.archive')}
                            aria-label={t('comments.archive')}
                          >
                            <Archive size={15} />
                          </button>
                        )}
                        </div>
                      </div>
                      {comment.reply_to_comment_id && (
                        <button
                          type="button"
                          onClick={() => repliedTo && jumpToComment(repliedTo.id)}
                          disabled={!repliedTo}
                          className="mt-2 flex w-full items-start gap-2 rounded-xl border-l-4 border-slate-300 bg-surface-card px-3 py-1.5 text-left text-xs text-slate-500 transition hover:border-qira-pistachio disabled:cursor-default"
                        >
                          <CornerUpLeft size={12} className="mt-0.5 shrink-0" />
                          {repliedTo ? (
                            <span className="min-w-0">
                              <span className="font-semibold text-slate-700">{t('comments.inReplyTo', { name: formatPerson(repliedTo.author) || '—' })}</span>
                              <span className="block truncate">{repliedTo.body.replace(/\s+/g, ' ').slice(0, 160)}</span>
                            </span>
                          ) : (
                            <span>{t('comments.replyTargetGone')}</span>
                          )}
                        </button>
                      )}
                      <MarkdownRenderer source={comment.body} members={members} className="mt-2" />
                    </div>
                    )
                  })
                )}
              </div>

              {commentArchiveError && (
                <p className="mt-3 rounded-2xl bg-rose-50 px-4 py-3 text-sm text-rose-600">{commentArchiveError}</p>
              )}

              {archivedTaskComments.length > 0 && (
                <div className="mt-4 rounded-xl bg-slate-50 px-3 py-2">
                  <button
                    type="button"
                    onClick={() => setCommentArchiveOpen((value) => !value)}
                    aria-expanded={commentArchiveOpen}
                    className="flex w-full items-center gap-2 text-left text-xs font-semibold text-slate-500 transition hover:text-slate-700"
                  >
                    {commentArchiveOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <Archive size={13} />
                    {t('comments.archived')} · {archivedTaskComments.length}
                  </button>
                  {commentArchiveOpen && (
                    <div className="mt-2 space-y-2">
                      {archivedTaskComments.map((comment) => {
                        const canRestore = canDeleteAuthoredContent(
                          activeProjectRole,
                          isSuperAdmin,
                          profile?.id,
                          comment.author_id,
                          currentTask.status
                        )
                        return (
                          <div key={comment.id} className="rounded-xl border border-slate-200 bg-surface-card p-3 opacity-80">
                            <div className="flex items-start justify-between gap-3">
                              <p className="min-w-0 truncate text-xs text-slate-500">
                                {formatPerson(comment.author) || '—'} · {formatDate(locale, comment.created_at)}
                                {comment.folded_into_description ? ` · ${t('comments.folded')}` : ''}
                              </p>
                              {canRestore && (
                                <button
                                  type="button"
                                  disabled={appIsStale || commentArchiveBusy === comment.id}
                                  onClick={() => void changeCommentArchived(comment.id, false)}
                                  title={appIsStale ? t('comments.staleApp') : t('attachments.restore')}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold text-qira-pistachio-dk transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  <RotateCcw size={12} />
                                  {t('attachments.restore')}
                                </button>
                              )}
                            </div>
                            <p className="mt-1 text-xs text-slate-500">
                              {t('comments.archivedBy')}: {archiverLabel(comment)}
                              {comment.archived_at ? ` · ${formatDate(locale, comment.archived_at)}` : ''}
                              {comment.archive_reason ? ` · ${comment.archive_reason}` : ''}
                            </p>
                            <MarkdownRenderer source={comment.body} members={members} className="mt-1 text-slate-500" />
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="mt-6 rounded-2xl border border-slate-200 bg-surface-card p-4">
              <p className="text-sm font-semibold text-slate-900">{t('task.activity')}</p>
              <div className="mt-4 space-y-3">
                {taskActivities.length === 0 ? (
                  <p className="rounded-2xl bg-slate-50 px-4 py-4 text-sm text-slate-500">{t('task.noActivity')}</p>
                ) : (
                  taskActivities.map((activity) => (
                    <div key={activity.id} className="rounded-2xl bg-slate-50 p-4">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <UserAvatar profile={activity.actor} size={30} muted={!activity.actor} />
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-slate-900">
                              {formatPerson(activity.actor) || t('task.system')}
                            </p>
                            <p className="text-xs text-slate-500">{formatDate(locale, activity.created_at)}</p>
                          </div>
                        </div>
                      </div>
                      <p className="mt-3 text-sm leading-6 text-slate-700">{activity.message}</p>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className={[
            'border-t border-slate-200 bg-slate-50 p-5 sm:p-6 lg:min-h-0 lg:overflow-y-auto lg:border-l lg:border-t-0',
            metaCollapsed ? 'lg:p-2' : '',
          ].join(' ')}>
            <button
              type="button"
              onClick={toggleMetaCollapsed}
              title={t(metaCollapsed ? 'task.expandPanel' : 'task.collapsePanel')}
              aria-label={t(metaCollapsed ? 'task.expandPanel' : 'task.collapsePanel')}
              className="mb-3 hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-surface-card text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 lg:flex"
            >
              {metaCollapsed ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
            </button>

            <div className={metaCollapsed ? 'space-y-5 lg:hidden' : 'space-y-5'}>
              <MetaSection title={t('task.status')}>
                <StatusDropdown
                  value={currentTask.status}
                  onChange={(status: TaskStatus) => void requestStatusChange(currentTask.id, status, () => quickUpdate({ status }))}
                  disabled={statusLocked}
                />
                {statusLocked && (
                  <p className="mt-1.5 text-xs text-slate-500">{t('task.statusLocked')}</p>
                )}
              </MetaSection>

              <MetaSection title={t('task.issueType')}>
                <select
                  value={currentTask.issue_type}
                  onChange={(event) => void quickUpdate({ issue_type: event.target.value as IssueType })}
                  className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                >
                  <option value="task">{t('issueType.task')}</option>
                  <option value="story">{t('issueType.story')}</option>
                  <option value="bug">{t('issueType.bug')}</option>
                </select>
              </MetaSection>

              <MetaSection title={t('task.priority')}>
                <select
                  value={currentTask.priority}
                  onChange={(event) => void quickUpdate({ priority: event.target.value as IssuePriority })}
                  className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                >
                  <option value="lowest">{t('priority.lowest')}</option>
                  <option value="low">{t('priority.low')}</option>
                  <option value="medium">{t('priority.medium')}</option>
                  <option value="high">{t('priority.high')}</option>
                  <option value="highest">{t('priority.highest')}</option>
                </select>
              </MetaSection>

              <MetaSection title={t('task.assignee')}>
                <MultiAssigneePicker value={currentAssigneeIds} onChange={handleAssigneesChange} members={members} placeholders={placeholders} />
              </MetaSection>

              <MetaSection title={t('task.reporter')}>
                <select
                  value={reporterValue}
                  onChange={(event) => void quickUpdate(personFields(event.target.value, 'reporter'))}
                  className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                >
                  <option value="">{t('common.unassigned')}</option>
                  {members.map((member) => (
                    <option key={member.id} value={member.id}>
                      {member.full_name || member.email}
                    </option>
                  ))}
                  {placeholders.length > 0 && (
                    <optgroup label={t('people.fromJira')}>
                      {placeholders.map((placeholder) => (
                        <option key={placeholder.id} value={`placeholder:${placeholder.id}`}>
                          {placeholder.display_name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </MetaSection>

              <MetaSection title={t('task.sprint')}>
                <select
                  value={currentTask.sprint_id ?? ''}
                  onChange={(event) => void quickUpdate({ sprint_id: event.target.value || null })}
                  className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                >
                  <option value="">{t('common.backlog')}</option>
                  {availableSprints.map((sprint) => (
                    <option key={sprint.id} value={sprint.id}>
                      {sprint.epic_id
                        ? `${sprint.name} — ${epics.find((epic) => epic.id === sprint.epic_id)?.title ?? t('task.epic')}`
                        : sprint.name}
                    </option>
                  ))}
                </select>
              </MetaSection>

               <MetaSection title={t('task.epic')}>
                 <select
                   disabled={Boolean(selectedSprint)}
                   value={effectiveEpicId}
                   onChange={(event) => void quickUpdate({ epic_id: event.target.value || null })}
                  className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio disabled:bg-slate-50"
                >
                  <option value="">{t('common.none')}</option>
                  {epics.filter((epic) => !epic.is_vision && epic.status !== 'archived').map((epic) => (
                    <option key={epic.id} value={epic.id}>
                      {epic.key} — {epic.title}
                    </option>
                  ))}
                 </select>
                 {selectedSprint && (
                   <p className="mt-2 text-xs text-slate-500">
                     {selectedSprint.epic_id
                       ? `${t('task.epic')}: ${epics.find((epic) => epic.id === selectedSprint.epic_id)?.title ?? t('common.none')}`
                       : t('common.none')}
                   </p>
                 )}
               </MetaSection>

               <MetaSection title={t('task.parentIssue')}>
                 <select
                   value={currentTask.parent_task_id ?? ''}
                   onChange={(event) => void quickUpdate({ parent_task_id: event.target.value || null })}
                   className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                 >
                   <option value="">{t('common.none')}</option>
                   {potentialParents.map((candidate) => (
                     <option key={candidate.id} value={candidate.id}>
                       {candidate.key} — {candidate.title}
                     </option>
                   ))}
                 </select>
               </MetaSection>

               <MetaSection title={t('task.links')}>
                 <div className="space-y-3">
                   <select
                     value={linkType}
                     onChange={(event) => setLinkType(event.target.value as TaskLinkType)}
                     className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                   >
                     <option value="blocks">{t('task.link.blocks')}</option>
                     <option value="relates_to">{t('task.link.relates_to')}</option>
                     <option value="duplicates">{t('task.link.duplicates')}</option>
                     <option value="supersedes">{t('task.link.supersedes')}</option>
                   </select>

                   <select
                     value={linkedTaskId}
                     onChange={(event) => setLinkedTaskId(event.target.value)}
                     className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                   >
                     <option value="">{t('task.selectIssue')}</option>
                     {linkableTasks.map((candidate) => (
                       <option key={candidate.id} value={candidate.id}>
                         {candidate.key} - {candidate.title}
                       </option>
                     ))}
                   </select>

                   <button
                     type="button"
                     disabled={!linkedTaskId}
                     onClick={handleAddLink}
                     className="inline-flex w-full items-center justify-center gap-2 rounded-2xl bg-qira-pistachio px-4 py-3 text-sm font-semibold text-white transition hover:bg-qira-pistachio-dk disabled:opacity-60"
                   >
                     <Link2 size={15} />
                     {t('task.addLink')}
                   </button>

                   <div className="space-y-2">
                     {relatedLinks.length === 0 ? (
                       <p className="rounded-2xl bg-surface-card px-4 py-4 text-sm text-slate-500">{t('task.noLinks')}</p>
                     ) : (
                       relatedLinks.map((link) => {
                         const isIncoming = link.target_task_id === currentTask.id
                         const linkedTask = isIncoming
                           ? tasks.find((item) => item.id === link.source_task_id) ?? link.source_task
                           : tasks.find((item) => item.id === link.target_task_id) ?? link.target_task
                         const canDeleteLink = canDeleteAuthoredContent(activeProjectRole, isSuperAdmin, profile?.id, link.created_by, currentTask.status)
                         // A link to an archived task is kept as a record, but it
                         // no longer says anything about this one — shown muted
                         // and labelled, so it reads as history rather than as a
                         // live "replaced by".
                         const isHistory = isArchivedStatus(linkedTask?.status)

                         return (
                           <div key={link.id} className={`rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 ${isHistory ? 'opacity-60' : ''}`}>
                             <div className="flex items-start justify-between gap-3">
                               <button
                                 type="button"
                                 onClick={() => linkedTask?.id && setOpenTaskId(linkedTask.id)}
                                 className="min-w-0 text-left"
                               >
                                 <p className="truncate text-sm font-semibold text-slate-900">
                                   {linkedTask?.key ?? '—'} - {linkedTask?.title ?? '—'}
                                 </p>
                                 <p className="mt-1 text-xs uppercase tracking-[0.12em] text-slate-400">
                                   {getLinkText(link.link_type, isIncoming)}{isHistory ? ` · ${t('task.link.history')}` : ''}
                                 </p>
                               </button>
                               {canDeleteLink && (
                                 <button
                                   type="button"
                                   onClick={() => void deleteTaskLink(link.id)}
                                   className="rounded-xl p-2 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"
                                 >
                                   <Trash2 size={14} />
                                 </button>
                               )}
                             </div>
                           </div>
                         )
                       })
                     )}
                   </div>
                 </div>
               </MetaSection>

               {taskLastAiAgent[currentTask.id] && (
                 <MetaSection title={t('task.lastAiAgent')}>
                   <span
                     className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${
                       agentBadgeClasses[taskLastAiAgent[currentTask.id].agent_name] ?? 'bg-slate-100 text-slate-600'
                     }`}
                   >
                     <Sparkles size={13} />
                     {t(`ai.agent.${taskLastAiAgent[currentTask.id].agent_name}`)}
                   </span>
                 </MetaSection>
               )}

               <MetaSection title={t('task.labels')}>
                 <input
                   value={draftLabels}
                  onChange={(event) => setDraftLabels(event.target.value)}
                  onBlur={persistDrafts}
                  placeholder={t('task.labelsPlaceholder')}
                  className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                />
              </MetaSection>

               <MetaSection title={t('task.dueDate')}>
                 <input
                   type="date"
                  value={currentTask.due_date ?? ''}
                  onChange={(event) => void quickUpdate({ due_date: event.target.value || null })}
                  className="w-full rounded-2xl border border-slate-200 bg-surface-card px-4 py-3 text-sm text-slate-900 outline-none transition focus:border-qira-pistachio"
                 />
               </MetaSection>

               <div className="rounded-2xl border border-slate-200 bg-surface-card p-4 text-sm text-slate-600">
                 <div className="flex items-center gap-2 text-slate-900">
                   <Timer size={16} />
                   <p className="font-semibold">{t('task.daysInStatus')}</p>
                 </div>
                 <p className="mt-2">{formatStatusAge(locale, currentTask)}</p>
                 <p className="mt-3"><span className="font-semibold text-slate-900">{t('task.cycleTime')}:</span> {cycleTime}</p>
                 <p className="mt-2"><span className="font-semibold text-slate-900">{t('task.started')}:</span> {formatDate(locale, currentTask.started_at)}</p>
                 <p className="mt-2"><span className="font-semibold text-slate-900">{t('task.completed')}:</span> {formatDate(locale, currentTask.completed_at)}</p>
                 <p className="mt-3"><span className="font-semibold text-slate-900">{t('task.created')}:</span> {formatDate(locale, currentTask.created_at)}</p>
                 <p className="mt-2"><span className="font-semibold text-slate-900">{t('task.updated')}:</span> {formatDate(locale, currentTask.updated_at)}</p>
               </div>
             </div>
           </div>
        </div>
      </aside>

      {prototypeOpen && canPrototype && (
        <PrototypeModal task={currentTask} onClose={() => setPrototypeOpen(false)} />
      )}

      {editPrompt && <EditPolicyDialog policy={editPrompt.policy} onChoose={editPrompt.resolve} />}

      {revisionDraft && (
        <RevisionDialog
          task={currentTask}
          title={revisionDraft.title}
          description={revisionDraft.description}
          comments={taskComments}
          onCancel={() => setRevisionDraft(null)}
          onDone={(newTaskId) => {
            setRevisionDraft(null)
            setOpenTaskId(newTaskId)
          }}
        />
      )}
    </FilePurposeContext.Provider>
  )
}
