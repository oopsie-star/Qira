import { useMemo, useState } from 'react'
import { DragDropContext, type DropResult } from '@hello-pangea/dnd'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { KanbanColumn } from './KanbanColumn'
import { BoardSwimLane, NO_EPIC_LANE, type BoardLane } from './BoardSwimLane'
import { useI18n } from '@/lib/i18n'
import { isTaskBlocked } from '@/lib/ops'
import { useStore } from '@/store'
import { matchesSearchText, passesSearchFilters, useSectionSearch } from '@/lib/sectionSearch'
import { STATUS_COLUMNS, isTerminalStatus, type TaskStatus } from '@/types'

const CLOSED_DROPPABLE_ID = '__closed__'

const DUE_SOON_MS = 3 * 24 * 60 * 60 * 1000

export function KanbanBoard() {
  const tasks = useStore((state) => state.tasks)
  const epics = useStore((state) => state.epics)
  const taskLinks = useStore((state) => state.taskLinks)
  const profileId = useStore((state) => state.profile?.id ?? null)
  const activeSprintId = useStore((state) => state.activeSprintId)
  const moveTask = useStore((state) => state.moveTask)
  const updateTask = useStore((state) => state.updateTask)
  const requestStatusChange = useStore((state) => state.requestStatusChange)

  // Stage 4a: the assignee dragging To do -> In progress gets the "Take into
  // work" window, anyone dragging In progress -> To do the reason window; the
  // card stays where it was until they confirm. Other moves are immediate.
  function move(taskId: string, toStatus: TaskStatus, toIndex: number) {
    const current = tasks.find((item) => item.id === taskId)
    if (!current || current.status === toStatus) return moveTask(taskId, toStatus, toIndex)
    return requestStatusChange(taskId, toStatus, () => moveTask(taskId, toStatus, toIndex))
  }
  const { t } = useI18n()

  const [quickFilters, setQuickFilters] = useState<string[]>([])
  // The search row under the top bar (SearchBar): text + type/status/assignee.
  const { query: searchQuery, filters: searchFilters, commentTaskIds } = useSectionSearch()
  const [showClosed, setShowClosed] = useState(false)
  const [groupByEpic, setGroupByEpic] = useState(true)
  const [showEmptyLanes, setShowEmptyLanes] = useState(false)

  const quickFilterOptions = [
    { id: 'blocked', label: t('board.quick.blocked') },
    { id: 'mine', label: t('board.quick.me') },
    { id: 'high', label: t('board.quick.high') },
    { id: 'bugs', label: t('board.quick.bugs') },
    { id: 'dueSoon', label: t('board.quick.dueSoon') },
    { id: 'unassigned', label: t('board.quick.unassigned') },
  ] as const

  const visibleTasks = useMemo(() => {
    // In a specific sprint: show ALL tasks IN THAT SPRINT — subtasks are valid
    // work items and their parent may be in the backlog or a different sprint.
    // The sprint_id check matters because fetchBoard also loads subtasks that
    // live outside the sprint, purely so a card can list its children; those are
    // context, not columns, and must not turn into cards here.
    // In all-sprints / kanban mode: show only top-level tasks to avoid
    // duplication — their subtasks are rolled up on the parent card.
    const isSpecificSprint = activeSprintId && activeSprintId !== 'all'
    let result = tasks.filter((task) => (
      isSpecificSprint ? task.sprint_id === activeSprintId : !task.parent_task_id
    ))

    for (const filterId of quickFilters) {
      if (filterId === 'blocked') result = result.filter((t) => isTaskBlocked(t.id, taskLinks, tasks))
      else if (filterId === 'mine') result = result.filter((t) => Boolean(profileId && t.assignee_id === profileId))
      else if (filterId === 'high') result = result.filter((t) => t.priority === 'high' || t.priority === 'highest')
      else if (filterId === 'bugs') result = result.filter((t) => t.issue_type === 'bug')
      else if (filterId === 'dueSoon') result = result.filter((t) => Boolean(
        t.due_date && t.status !== 'done' && new Date(t.due_date).getTime() - Date.now() <= DUE_SOON_MS
      ))
      else if (filterId === 'unassigned') result = result.filter((t) => !t.assignee_id)
    }

    if (searchQuery) {
      // A card stays when it matches, or (in all-sprints mode, where subtasks
      // roll up onto their parent's card) when one of its subtasks does.
      const parentsOfMatches = isSpecificSprint
        ? null
        : new Set(
            tasks
              .filter((t) => t.parent_task_id && matchesSearchText(t, searchQuery, commentTaskIds))
              .map((t) => t.parent_task_id as string),
          )
      result = result.filter((t) => matchesSearchText(t, searchQuery, commentTaskIds) || Boolean(parentsOfMatches?.has(t.id)))
    }
    result = result.filter((t) => passesSearchFilters(t, searchFilters))

    return result
  }, [tasks, taskLinks, profileId, activeSprintId, quickFilters, searchQuery, searchFilters, commentTaskIds])

  // Active workflow columns never include terminal-status tasks (cancelled /
  // archived / deleted) — those live in the separate "Closed" column.
  const columns = useMemo(() => {
    const map: Record<'todo' | 'in_progress' | 'done', typeof visibleTasks> = {
      todo: [],
      in_progress: [],
      done: [],
    }

    for (const task of visibleTasks) {
      if (isTerminalStatus(task.status)) continue
      map[task.status as 'todo' | 'in_progress' | 'done'].push(task)
    }

    for (const status of STATUS_COLUMNS) {
      const key = status as 'todo' | 'in_progress' | 'done'
      map[key] = map[key].slice().sort((a, b) => a.position - b.position)
    }

    return map
  }, [visibleTasks])

  const closedTasks = useMemo(
    () => visibleTasks.filter((task) => isTerminalStatus(task.status)).sort((a, b) => a.position - b.position),
    [visibleTasks]
  )

  // Group the board into epic swimlanes: every epic is its own band holding the
  // work assigned to it (plus a "no epic" band), so epics are visible on the
  // board as containers rather than only as a label on a card.
  const grouped = groupByEpic && epics.length > 0

  const lanes = useMemo<{ withWork: BoardLane[]; empty: BoardLane[] }>(() => {
    if (!grouped) return { withWork: [], empty: [] }
    // Every epic gets a lane — even an empty one, so it's visible and can be
    // dropped into. Empty lanes render collapsed. The pinned "Product Vision"
    // epic is a description card, not a work container, and an archived epic is
    // off the board by definition — neither gets a lane.
    const laneEpics = epics.filter((epic) => !epic.is_vision && epic.status !== 'archived')
    const laneEpicIds = new Set(laneEpics.map((epic) => epic.id))

    const byEpic = new Map<string, typeof visibleTasks>()
    const noEpic: typeof visibleTasks = []

    for (const task of visibleTasks) {
      // A task whose epic has no lane — it sits in the vision epic, or in one
      // that was archived under it — belongs in "no epic", NOT in a bucket no
      // lane reads. Bucketing it by epic_id regardless is what used to drop it
      // off the board silently: present in the data, in no column anywhere.
      if (task.epic_id && laneEpicIds.has(task.epic_id)) {
        const bucket = byEpic.get(task.epic_id)
        if (bucket) bucket.push(task)
        else byEpic.set(task.epic_id, [task])
      } else {
        noEpic.push(task)
      }
    }

    const epicLanes: BoardLane[] = laneEpics.map((epic) => ({
      id: epic.id,
      epic,
      tasks: byEpic.get(epic.id) ?? [],
    }))

    const allLanes = noEpic.length > 0
      ? [...epicLanes, { id: NO_EPIC_LANE, epic: null, tasks: noEpic }]
      : epicLanes

    // Split rather than merely sort. A project accumulates far more epics than
    // any one sprint touches — MOMNA has 13 lane-bearing epics against a sprint
    // holding a single task — so a board that renders every epic is 12 blank
    // headers and one card. Sinking the blanks to the bottom was not enough:
    // they still fill the first screen, and the board reads as "the tasks are
    // gone". Only lanes with work are shown; the rest stay reachable behind one
    // summary row, because dropping a task into an empty epic's lane is how you
    // reassign its epic and that has to keep working.
    const hasWork = (lane: BoardLane) => lane.tasks.some((task) => !isTerminalStatus(task.status))
    return {
      withWork: allLanes.filter(hasWork),
      empty: allLanes.filter((lane) => !hasWork(lane)),
    }
  }, [grouped, visibleTasks, epics])

  function toggleFilter(id: string) {
    setQuickFilters((prev) => prev.includes(id) ? prev.filter((f) => f !== id) : [...prev, id])
  }

  function onDragEnd(result: DropResult) {
    const { destination, source, draggableId } = result
    if (!destination) return
    if (
      destination.droppableId === source.droppableId &&
      destination.index === source.index
    ) return

    if (grouped) {
      // Swimlane droppables are `<laneId>::<status>`.
      const [sourceLane] = source.droppableId.split('::')
      const [targetLane, targetStatus] = destination.droppableId.split('::')
      // Dropping onto a lane's Closed column is a no-op.
      if (!STATUS_COLUMNS.includes(targetStatus as TaskStatus)) return
      // Moving across lanes re-assigns the task's epic.
      if (sourceLane !== targetLane) {
        void updateTask(draggableId, { epic_id: targetLane === NO_EPIC_LANE ? null : targetLane })
      }
      void move(draggableId, targetStatus as TaskStatus, destination.index)
      return
    }

    // Only the three workflow columns are valid drop targets. Dropping onto the
    // Closed column is a no-op (close a task via its status dropdown); dragging a
    // closed task back onto a workflow column restores it to that status.
    if (!STATUS_COLUMNS.includes(destination.droppableId as TaskStatus)) return
    void move(draggableId, destination.droppableId as TaskStatus, destination.index)
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* Compact quick-filter strip */}
      <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-slate-100 px-3 py-1.5 sm:px-4">
        {quickFilterOptions.map((filter) => (
          <button
            key={filter.id}
            type="button"
            onClick={() => toggleFilter(filter.id)}
            className={[
              'shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition',
              quickFilters.includes(filter.id)
                ? 'bg-qira-pistachio text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200',
            ].join(' ')}
          >
            {filter.label}
          </button>
        ))}
        {quickFilters.length > 0 && (
          <button
            type="button"
            onClick={() => setQuickFilters([])}
            className="shrink-0 rounded-full bg-slate-800 px-3 py-1 text-xs font-semibold text-white transition hover:bg-slate-700"
          >
            {t('board.quick.clear')}
          </button>
        )}

        {/* Group the board into epic swimlanes */}
        {epics.length > 0 && (
          <button
            type="button"
            onClick={() => setGroupByEpic((v) => !v)}
            className={[
              'ml-auto shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition',
              groupByEpic ? 'bg-qira-pistachio text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200',
            ].join(' ')}
          >
            {t('board.groupByEpic')}
          </button>
        )}

        {/* Reveal the terminal (cancelled / archived / deleted) tasks */}
        <button
          type="button"
          onClick={() => setShowClosed((v) => !v)}
          className={[
            'shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition',
            epics.length > 0 ? '' : 'ml-auto',
            showClosed ? 'bg-slate-700 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200',
          ].join(' ')}
        >
          {t('board.closed')}{closedTasks.length > 0 ? ` · ${closedTasks.length}` : ''}
        </button>
      </div>

      {grouped ? (
        // Swimlanes: the page scrolls vertically through epics; each lane scrolls
        // its own columns horizontally (swipe on mobile).
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4">
          <DragDropContext onDragEnd={onDragEnd}>
            <div className="space-y-3">
              {lanes.withWork.map((lane) => (
                <BoardSwimLane
                  key={lane.id}
                  lane={lane}
                  showClosed={showClosed}
                  sprintId={activeSprintId}
                />
              ))}

              {lanes.empty.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => setShowEmptyLanes((value) => !value)}
                    className="flex w-full items-center justify-center gap-2 rounded-2xl border border-dashed border-slate-300 bg-surface-card/60 px-3 py-2.5 text-xs font-semibold text-slate-500 transition hover:border-slate-400 hover:text-slate-700"
                  >
                    {showEmptyLanes ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    {t('board.emptyEpics', { count: lanes.empty.length })}
                  </button>
                  {showEmptyLanes && lanes.empty.map((lane) => (
                    <BoardSwimLane
                      key={lane.id}
                      lane={lane}
                      showClosed={showClosed}
                      sprintId={activeSprintId}
                    />
                  ))}
                </>
              )}
            </div>
          </DragDropContext>
        </div>
      ) : (
        <div className="min-h-0 flex-1 snap-x snap-proximity overflow-x-auto overflow-y-hidden px-3 py-3 sm:snap-none sm:px-4 sm:py-3">
          <DragDropContext onDragEnd={onDragEnd}>
            <div className="flex h-full gap-3 sm:gap-4">
              {STATUS_COLUMNS.map((status) => (
                <KanbanColumn
                  key={status}
                  status={status}
                  tasks={columns[status as 'todo' | 'in_progress' | 'done']}
                  sprintId={activeSprintId}
                />
              ))}
              {showClosed && (
                <KanbanColumn
                  status="archived"
                  title={t('board.closed')}
                  droppableId={CLOSED_DROPPABLE_ID}
                  disableCreate
                  tasks={closedTasks}
                  sprintId={activeSprintId}
                />
              )}
            </div>
          </DragDropContext>
        </div>
      )}
    </div>
  )
}
