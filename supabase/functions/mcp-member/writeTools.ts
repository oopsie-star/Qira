// The two writes a person can be granted, one by one, by a super admin
// (member_mcp_grants, migration 20261207000000): create tasks and change task
// status, each in one project. Both run in the database AS the person
// (member_mcp_create_task / member_mcp_set_task_status), so the app's own
// rules apply; the grant is checked here for a clear answer and again in SQL.
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.8'

import { possibleDuplicates } from '../mcp-server/tools/duplicates.ts'
import { ToolError } from '../mcp-server/tools/errors.ts'
import { resolveEpicByKeyOrTitle, resolveSprintByName } from '../mcp-server/tools/resolvers.ts'
import { ISSUE_PRIORITIES, ISSUE_TYPES } from '../mcp-server/types.ts'

import { type Caller, type GrantScope, hasGrant } from './caller.ts'
import { requireProject, requireTask } from './tools.ts'

const MEMBER_STATUSES = ['todo', 'in_progress', 'done', 'cancelled']
const HOURLY_LIMIT: Record<string, number> = { member_create_task: 20, member_set_task_status: 60 }

function requireGrant(caller: Caller, projectId: string, projectKey: string, scope: GrantScope) {
  if (!hasGrant(caller, projectId, scope)) {
    const what = scope === 'create_task' ? 'create tasks' : 'change task status'
    throw new ToolError(
      `You have no approved right to ${what} in ${projectKey}. It is granted individually: ask for it on Qira's Operations page (MCP section), with a reason.`,
    )
  }
}

async function checkRate(admin: SupabaseClient, caller: Caller, action: string) {
  const { count, error } = await admin
    .from('agent_audit_log')
    .select('id', { count: 'exact', head: true })
    .eq('agent_profile_id', caller.profileId)
    .eq('action_type', action)
    .gte('created_at', new Date(Date.now() - 60 * 60 * 1000).toISOString())
  if (error) throw new ToolError(`Failed to check the rate: ${error.message}`)
  if ((count ?? 0) >= HOURLY_LIMIT[action]) {
    throw new ToolError(`Limit reached: ${HOURLY_LIMIT[action]} per hour for ${action.replace('member_', '')} through MCP. Wait, or use the app.`)
  }
}

async function audit(admin: SupabaseClient, caller: Caller, row: { project_id: string; task_id: string | null; action_type: string; payload: unknown; result: unknown }) {
  // No agent_name, as with comments: it drives the operator agents' gate.
  const { error } = await admin.from('agent_audit_log').insert({ agent_type: 'mcp', agent_profile_id: caller.profileId, ...row })
  if (error) console.error('[mcp-member] agent_audit_log failed', error.message)
}

async function notify(admin: SupabaseClient, rows: { profile_id: string; title: string }[], common: { project_id: string; task_id: string; body: string }, telegramIds: string[], subject: string) {
  if (rows.length) {
    const { error } = await admin.from('notifications').insert(rows.map((r) => ({ ...r, ...common, notification_type: 'automation' })))
    if (error) console.error('[mcp-member] notifications failed', error.message)
  }
  const supabaseUrl = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  if (!supabaseUrl || !serviceKey || (!rows.length && !telegramIds.length)) return
  try {
    await fetch(`${supabaseUrl}/functions/v1/send-task-notification`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient_ids: rows.map((r) => r.profile_id), telegram_recipient_ids: telegramIds,
        project_id: common.project_id, task_id: common.task_id, subject, body_text: common.body,
      }),
    })
  } catch (error) {
    console.error('[mcp-member] notification failed', error)
  }
}

async function projectMemberIds(admin: SupabaseClient, projectId: string): Promise<{ id: string; email: string }[]> {
  const { data, error } = await admin.from('project_members').select('profile_id, profiles(id, email)').eq('project_id', projectId)
  if (error) throw new ToolError(`Failed to load project members: ${error.message}`)
  return (data ?? [])
    .map((r) => r.profiles as unknown as { id: string; email: string } | null)
    .filter((p): p is { id: string; email: string } => Boolean(p?.id))
}

/** "…: permission denied" from Postgres → the sentence a person can act on. */
function sqlError(message: string): ToolError {
  if (message.includes('universal_task_status')) {
    return new ToolError('This task has several assignees: only a project manager or admin can change its status.')
  }
  return new ToolError(message)
}

export async function memberCreateTask(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) {
  const project = requireProject(caller, args.project)
  requireGrant(caller, project.id, project.key, 'create_task')

  const title = typeof args.title === 'string' ? args.title.trim() : ''
  if (!title) throw new ToolError('"title" is required.')
  if (title.length > 300) throw new ToolError('"title" is over 300 characters.')
  const description = typeof args.description === 'string' ? args.description : ''
  if (description.length > 50000) throw new ToolError('"description" is over 50000 characters.')
  const issueType = typeof args.issue_type === 'string' ? args.issue_type : 'task'
  const priority = typeof args.priority === 'string' ? args.priority : 'medium'
  if (!(ISSUE_TYPES as string[]).includes(issueType)) throw new ToolError(`"issue_type" must be one of: ${ISSUE_TYPES.join(', ')}.`)
  if (!(ISSUE_PRIORITIES as string[]).includes(priority)) throw new ToolError(`"priority" must be one of: ${ISSUE_PRIORITIES.join(', ')}.`)

  await checkRate(admin, caller, 'member_create_task')

  const members = await projectMemberIds(admin, project.id)
  let assigneeId: string | null = null
  if (typeof args.assignee_email === 'string' && args.assignee_email.trim()) {
    const email = args.assignee_email.trim().toLowerCase()
    const found = members.find((m) => m.email.toLowerCase() === email)
    if (!found) throw new ToolError(`${args.assignee_email} is not a member of ${project.key}. get_project lists who is.`)
    assigneeId = found.id
  }
  const epic = typeof args.epic === 'string' && args.epic.trim() ? await resolveEpicByKeyOrTitle(admin, project.id, args.epic.trim()) : null
  const sprint = typeof args.sprint === 'string' && args.sprint.trim() ? await resolveSprintByName(admin, project.id, args.sprint.trim(), epic?.id) : null

  const { data, error } = await admin.rpc('member_mcp_create_task', {
    p_actor: caller.profileId,
    p_project: project.id,
    p_title: title,
    p_description: description,
    p_issue_type: issueType,
    p_priority: priority,
    p_assignee: assigneeId,
    p_epic: epic?.id ?? null,
    p_sprint: sprint?.id ?? null,
  })
  if (error) throw sqlError(error.message)
  const created = data as { id: string; key: string; title: string; status: string }

  const authorName = caller.fullName || caller.email
  await notify(admin, [], { project_id: project.id, task_id: created.id, body: created.title },
    members.map((m) => m.id).filter((id) => id !== caller.profileId), `${authorName} created ${created.key}`)

  const dups = await possibleDuplicates(admin, project.id, created.title, created.id, epic?.id ?? null).catch(() => [])
  const result = {
    key: created.key,
    id: created.id,
    title: created.title,
    status: created.status,
    reporter_email: caller.email,
    ...(dups.length
      ? {
          possible_duplicates: dups,
          duplicate_hint: 'Similar live tasks exist. Show them to your human; if this one is a duplicate, say so in a comment on it — you cannot archive tasks.',
        }
      : {}),
  }
  await audit(admin, caller, {
    project_id: project.id, task_id: created.id, action_type: 'member_create_task',
    payload: { project: project.key, title, issue_type: issueType, priority, assignee_email: args.assignee_email ?? null, epic: args.epic ?? null, sprint: args.sprint ?? null, token_label: caller.tokenLabel },
    result: { key: created.key, id: created.id },
  })
  return result
}

export async function memberSetTaskStatus(admin: SupabaseClient, caller: Caller, args: Record<string, unknown>) {
  const task = await requireTask(admin, caller, args.task)
  const project = caller.projects.find((p) => p.id === task.project_id)!
  requireGrant(caller, project.id, project.key, 'change_status')

  const status = typeof args.status === 'string' ? args.status : ''
  if (!MEMBER_STATUSES.includes(status)) throw new ToolError(`"status" must be one of: ${MEMBER_STATUSES.join(', ')}. Archive and trash are not available through MCP.`)
  const comment = typeof args.comment === 'string' ? args.comment.trim() : ''

  await checkRate(admin, caller, 'member_set_task_status')

  const { data, error } = await admin.rpc('member_mcp_set_task_status', {
    p_actor: caller.profileId, p_task: task.id, p_status: status, p_comment: comment || null,
  })
  if (error) throw sqlError(error.message)
  const out = data as { key: string; status: string; changed: boolean; via?: string }

  if (out.changed) {
    // As the app does: the assignee moving it tells the author; anyone else tells the assignees and the author.
    const assignees = task.assignee_ids?.length ? task.assignee_ids : task.assignee_id ? [task.assignee_id] : []
    const recipients = [...new Set(assignees.includes(caller.profileId) ? [task.reporter_id] : [...assignees, task.reporter_id])]
      .filter((id): id is string => typeof id === 'string' && id !== caller.profileId)
    const actorName = caller.fullName || caller.email
    const title = `${actorName} moved ${task.key} to ${out.status.replace('_', ' ')}`
    const members = await projectMemberIds(admin, task.project_id).catch(() => [])
    await notify(admin, recipients.map((id) => ({ profile_id: id, title })), { project_id: task.project_id, task_id: task.id, body: task.title },
      members.map((m) => m.id).filter((id) => id !== caller.profileId), title)
  }

  await audit(admin, caller, {
    project_id: task.project_id, task_id: task.id, action_type: 'member_set_task_status',
    payload: { task: task.key, from: task.status, status, comment: comment || null, token_label: caller.tokenLabel },
    result: out,
  })
  return {
    ...out,
    ...(out.via === 'take_in_work' && out.status !== 'in_progress'
      ? { note: 'Shared task: you are marked as working on it; its status is changed by a project manager.' }
      : {}),
  }
}
