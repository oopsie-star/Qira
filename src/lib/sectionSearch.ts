// What the search row (SearchBar) means for a list of tasks or map blocks.
// Sections call these instead of re-implementing the rules, so the backlog,
// the board, the archive and the "also found in" counts all agree.

import { useMemo } from 'react'
import { matchesTaskSearch, normalizeSearchText, parseTaskSearch, type TaskSearchQuery } from '@/lib/taskSearch'
import { UNASSIGNED, useSearchStore } from '@/store/searchStore'
import type { IssueType, ProjectMapBlock, Task, TaskStatus } from '@/types'

export interface SearchFilters {
  types: IssueType[]
  statuses: TaskStatus[]
  assignees: string[]
}

type FilterableTask = Pick<Task, 'issue_type' | 'status' | 'assignee_id'> & { assignee_ids?: string[] | null }

/** Basic filters (type, status, assignee); an empty list = no condition. */
export function passesSearchFilters(task: FilterableTask, filters: SearchFilters): boolean {
  if (filters.types.length && !filters.types.includes(task.issue_type)) return false
  if (filters.statuses.length && !filters.statuses.includes(task.status)) return false
  if (filters.assignees.length) {
    const ids = new Set([task.assignee_id, ...(task.assignee_ids ?? [])].filter(Boolean) as string[])
    const ok = filters.assignees.some((id) => (id === UNASSIGNED ? ids.size === 0 : ids.has(id)))
    if (!ok) return false
  }
  return true
}

export function hasSearchFilters(filters: SearchFilters): boolean {
  return Boolean(filters.types.length || filters.statuses.length || filters.assignees.length)
}

/** Text match: the task's own fields (taskSearch rules) or one of its comments. */
export function matchesSearchText(
  task: Pick<Task, 'id' | 'key' | 'title' | 'description' | 'labels'>,
  query: TaskSearchQuery | null,
  commentTaskIds: Set<string> | null,
): boolean {
  if (!query) return true
  return matchesTaskSearch(task, query) || Boolean(commentTaskIds?.has(task.id))
}

/** A map block matches when its title and text hold the phrase or every word. */
export function matchesMapBlock(block: Pick<ProjectMapBlock, 'title' | 'body'>, query: TaskSearchQuery | null): boolean {
  if (!query) return true
  const all = normalizeSearchText(`${block.title ?? ''} ${block.body ?? ''}`)
  return all.includes(query.phrase) || query.words.every((w) => all.includes(w))
}

/** The search row's state, parsed once per change. */
export function useSectionSearch() {
  const text = useSearchStore((s) => s.text)
  const types = useSearchStore((s) => s.types)
  const statuses = useSearchStore((s) => s.statuses)
  const assignees = useSearchStore((s) => s.assignees)
  const commentTaskIds = useSearchStore((s) => s.commentTaskIds)
  const query = useMemo(() => parseTaskSearch(text), [text])
  const filters = useMemo<SearchFilters>(() => ({ types, statuses, assignees }), [types, statuses, assignees])
  return { text, query, filters, commentTaskIds, active: Boolean(query) || hasSearchFilters(filters) }
}
