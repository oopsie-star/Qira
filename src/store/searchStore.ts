import { create } from 'zustand'
import type { IssueType, TaskStatus } from '@/types'

// The search row under the top bar (src/components/layout/SearchBar.tsx).
// One query for every project section — backlog, board, map, archive — so a
// link "also found on the board" carries the same query to the board.
//
// Kept out of the main store on purpose: it is UI state of one bar, and the
// sections only read it.

/** Assignee filter value for "nobody is assigned". */
export const UNASSIGNED = '__unassigned__'

export interface SectionSearchState {
  /** Free text: key, title, description, labels — and comments (commentTaskIds). */
  text: string
  types: IssueType[]
  statuses: TaskStatus[]
  /** Profile ids, or UNASSIGNED. */
  assignees: string[]
  /**
   * Tasks of the active project whose live comments match `text` — found on the
   * server (comments are not loaded with the lists). Null = not known yet / no text.
   */
  commentTaskIds: Set<string> | null
  setText: (text: string) => void
  setTypes: (types: IssueType[]) => void
  setStatuses: (statuses: TaskStatus[]) => void
  setAssignees: (assignees: string[]) => void
  setCommentTaskIds: (ids: Set<string> | null) => void
  clearFilters: () => void
  clearAll: () => void
}

export const useSearchStore = create<SectionSearchState>((set) => ({
  text: '',
  types: [],
  statuses: [],
  assignees: [],
  commentTaskIds: null,
  setText: (text) => set({ text }),
  setTypes: (types) => set({ types }),
  setStatuses: (statuses) => set({ statuses }),
  setAssignees: (assignees) => set({ assignees }),
  setCommentTaskIds: (commentTaskIds) => set({ commentTaskIds }),
  clearFilters: () => set({ types: [], statuses: [], assignees: [] }),
  clearAll: () => set({ text: '', types: [], statuses: [], assignees: [], commentTaskIds: null }),
}))
