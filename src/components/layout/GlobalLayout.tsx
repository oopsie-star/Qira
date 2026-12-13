import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate, useParams, useLocation } from 'react-router-dom'
import { DuplicatesBar } from '@/components/common/Duplicates'
import { projectPath, sectionFromPathname } from '@/lib/projectRoutes'
import { LeftSidebar } from './LeftSidebar'
import { MobileBottomBar } from './MobileBottomBar'
import { TopNavbar } from './TopNavbar'
import { SearchBar } from './SearchBar'
import { AiAssistant } from '@/components/ai/AiAssistant'
import { CommandPalette } from '@/components/common/CommandPalette'
import { RealtimeSync } from '@/components/common/RealtimeSync'
import { Toaster } from '@/components/common/Toaster'
import { UpdateBanner } from '@/components/common/UpdateBanner'
import { WorkTransitionModal } from '@/components/task/WorkTransitionModal'
import { OwnerRequestsInbox } from '@/components/common/OwnerRequests'
import { WeeklyDigestModal } from '@/components/common/WeeklyDigestModal'
import { useAuthContext } from '@/auth/AuthContext'
import { useStore } from '@/store'

interface GlobalLayoutProps {
  children: ReactNode
}

export function GlobalLayout({ children }: GlobalLayoutProps) {
  const { profile } = useAuthContext()
  const fetchProjects = useStore((state) => state.fetchProjects)
  const fetchMembers = useStore((state) => state.fetchMembers)
  const fetchPlaceholders = useStore((state) => state.fetchPlaceholders)
  const fetchProjectWebhooks = useStore((state) => state.fetchProjectWebhooks)
  const fetchTaskLinks = useStore((state) => state.fetchTaskLinks)
  const fetchTaskLastAiAgent = useStore((state) => state.fetchTaskLastAiAgent)
  const fetchAttachmentNotes = useStore((state) => state.fetchAttachmentNotes)
  const logActivityEvent = useStore((state) => state.logActivityEvent)
  const fetchWeeklyDigestIfDue = useStore((state) => state.fetchWeeklyDigestIfDue)
  const fetchProjectTaskCount = useStore((state) => state.fetchProjectTaskCount)
  const fetchPendingMembers = useStore((state) => state.fetchPendingMembers)
  const activeProjectId = useStore((state) => state.activeProjectId)
  const activeProjectName = useStore((state) => state.projects.find((p) => p.id === state.activeProjectId)?.name)
  const projects = useStore((state) => state.projects)
  const setActiveProjectId = useStore((state) => state.setActiveProjectId)
  const profileId = useStore((state) => state.profile?.id)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const { projectKey } = useParams()
  const navigate = useNavigate()
  const location = useLocation()

  const isAdmin = profile?.role === 'admin'

  useEffect(() => {
    fetchProjects()
  }, [fetchProjects, profileId])

  // The URL is the source of truth for which project is active. When the key in
  // the path resolves to a project, make it active; if it points to an unknown
  // project, fall back to the active/first one's scoped URL.
  useEffect(() => {
    if (!projectKey || projects.length === 0) return
    const match = projects.find((p) => p.key === projectKey)
    if (match) {
      if (match.id !== activeProjectId) setActiveProjectId(match.id)
    } else {
      const fallback = projects.find((p) => p.id === activeProjectId) ?? projects[0]
      if (fallback) navigate(projectPath(fallback.key, sectionFromPathname(location.pathname)), { replace: true })
    }
  }, [projectKey, projects, activeProjectId, setActiveProjectId, navigate, location.pathname])

  useEffect(() => {
    if (activeProjectId) {
      void Promise.all([
        fetchMembers(),
        fetchPlaceholders(),
        fetchProjectWebhooks(),
        fetchTaskLinks(),
        fetchTaskLastAiAgent(),
        fetchAttachmentNotes(),
        fetchProjectTaskCount(),
      ])
    }
  }, [
    activeProjectId,
    fetchMembers,
    fetchPlaceholders,
    fetchProjectWebhooks,
    fetchTaskLinks,
    fetchTaskLastAiAgent,
    fetchAttachmentNotes,
    fetchProjectTaskCount,
  ])

  useEffect(() => {
    if (isAdmin) void fetchPendingMembers()
  }, [isAdmin, fetchPendingMembers])

  // Once per browser tab (not per page/route — GlobalLayout remounts on every
  // page navigation), log that this person opened the app.
  useEffect(() => {
    if (activeProjectId && !sessionStorage.getItem('nojira:logged-login')) {
      sessionStorage.setItem('nojira:logged-login', '1')
      void logActivityEvent('login')
    }
  }, [activeProjectId, logActivityEvent])

  // Fires per project entered, not once for the whole app — asks again
  // every time activeProjectId changes (switching projects, or the URL
  // resolving one on load). Gating (account age, once per project per
  // calendar day) lives in the store action itself, so re-asking about a
  // project already shown today is a cheap no-op.
  useEffect(() => {
    if (profileId && activeProjectId) void fetchWeeklyDigestIfDue()
  }, [profileId, activeProjectId, fetchWeeklyDigestIfDue])

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-surface-board">
      <TopNavbar onToggleSidebar={() => setSidebarOpen((v) => !v)} />
      <SearchBar />
      <UpdateBanner />
      <WorkTransitionModal />
      <OwnerRequestsInbox />
      <DuplicatesBar />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {sidebarOpen && (
          <div
            className="fixed inset-0 z-30 bg-slate-950/40 lg:hidden"
            onClick={() => setSidebarOpen(false)}
          />
        )}
        <LeftSidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
        <main className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-surface-board pb-[var(--qira-mobile-nav-h)] lg:pb-0">
          {children}
        </main>
      </div>
      <MobileBottomBar />
      <AiAssistant projectName={activeProjectName} />
      <CommandPalette />
      <RealtimeSync />
      <Toaster />
      <WeeklyDigestModal />
    </div>
  )
}
