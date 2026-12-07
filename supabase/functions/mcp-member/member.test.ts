// The employee MCP server's boundaries: who gets in, what they see, and that
// the only write is a comment as themselves.
//
// Run: deno test --no-check --allow-env member.test.ts

import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts'

import { FakeAdmin } from '../mcp-server/testing/fakeAdmin.ts'
import { authenticate, extractToken, sha256Hex, type Caller } from './caller.ts'
import { fileToContent, handleMemberRequest } from './handler.ts'
import { MEMBER_TOOL_SCHEMAS } from './schema.ts'
import { MEMBER_TOOL_HANDLERS, mentionedIdsInBody, ToolError } from './tools.ts'

const MINE = '11111111-1111-4111-8111-111111111111'
const OTHER = '99999999-9999-4999-8999-999999999999'
const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TASK = '22222222-2222-4222-8222-222222222222'
const FOREIGN_TASK = '33333333-3333-4333-8333-333333333333'
const TOKEN = `qira_${'ab'.repeat(32)}`

async function fixture() {
  Deno.env.delete('SUPABASE_URL') // no real notification calls from tests
  const task = (id: string, project: string, key: string, status = 'todo') => ({
    id, project_id: project, key, title: key, description: 'd', status, issue_type: 'task', priority: 'medium',
    epic_id: null, sprint_id: null, assignee_id: BOB, reporter_id: BOB, assignee_ids: [BOB], due_date: null,
    attachments: [], archived_attachments: [], created_at: '2026-01-01', updated_at: '2026-01-01',
  })
  return new FakeAdmin({
    member_mcp_tokens: [{
      id: 'tok', profile_id: ME, label: 'Codex', token_hash: await sha256Hex(TOKEN),
      expires_at: '2099-01-01T00:00:00Z', revoked_at: null, last_used_at: null,
    }],
    profiles: [
      { id: ME, email: 'me@x.io', full_name: 'Me Myself', role: 'member', approved: true },
      { id: BOB, email: 'bob@x.io', full_name: 'Bob Builder', role: 'member', approved: true },
    ],
    projects: [{ id: MINE, key: 'MINE', name: 'Mine', description: null }, { id: OTHER, key: 'OTHER', name: 'Other', description: null }],
    project_members: [
      { project_id: MINE, profile_id: ME, profiles: { id: ME, email: 'me@x.io', full_name: 'Me Myself' } },
      { project_id: MINE, profile_id: BOB, profiles: { id: BOB, email: 'bob@x.io', full_name: 'Bob Builder' } },
      { project_id: OTHER, profile_id: BOB, profiles: { id: BOB, email: 'bob@x.io', full_name: 'Bob Builder' } },
    ],
    tasks: [task(TASK, MINE, 'MINE-1'), task(FOREIGN_TASK, OTHER, 'OTHER-1'), task('44444444-4444-4444-8444-444444444444', MINE, 'MINE-2', 'archived')],
    task_comments: [],
    task_activities: [],
    notifications: [],
    agent_audit_log: [],
  })
}

async function me(db: FakeAdmin): Promise<Caller> {
  const caller = await authenticate(db as never, TOKEN)
  assert(caller)
  return caller
}

Deno.test('token from header or from /t/<token> path', () => {
  assertEquals(extractToken(new Request('https://x/functions/v1/mcp-member', { headers: { Authorization: `Bearer ${TOKEN}` } })), TOKEN)
  assertEquals(extractToken(new Request(`https://x/functions/v1/mcp-member/t/${TOKEN}`)), TOKEN)
  assertEquals(extractToken(new Request('https://x/functions/v1/mcp-member')), '')
})

Deno.test('caller sees only own projects', async () => {
  const db = await fixture()
  const caller = await me(db)
  assertEquals(caller.projects.map((p) => p.key), ['MINE'])
})

Deno.test('revoked, expired, unknown and unapproved tokens are refused', async () => {
  for (const mutate of [
    (db: FakeAdmin) => { db.tables.member_mcp_tokens[0].revoked_at = '2026-01-01' },
    (db: FakeAdmin) => { db.tables.member_mcp_tokens[0].expires_at = '2020-01-01T00:00:00Z' },
    (db: FakeAdmin) => { db.tables.profiles[0].approved = false },
  ]) {
    const db = await fixture()
    mutate(db)
    assertEquals(await authenticate(db as never, TOKEN), null)
  }
  const db = await fixture()
  assertEquals(await authenticate(db as never, `qira_${'cd'.repeat(32)}`), null)
  assertEquals(await authenticate(db as never, 'not-a-token'), null)
})

Deno.test('a task of another project answers like a missing one', async () => {
  const db = await fixture()
  const caller = await me(db)
  await assertRejects(() => MEMBER_TOOL_HANDLERS.get_task(db as never, caller, { task: 'OTHER-1' }), ToolError, 'not found')
  await assertRejects(() => MEMBER_TOOL_HANDLERS.add_comment(db as never, caller, { task: 'OTHER-1', body: 'x' }), ToolError, 'not found')
  await assertRejects(() => MEMBER_TOOL_HANDLERS.list_tasks(db as never, caller, { project: 'OTHER' }), ToolError, 'not found among your projects')
  assertEquals(db.inserted.filter((i) => i.table === 'task_comments').length, 0)
})

Deno.test('no write tool other than add_comment is exposed or callable', async () => {
  const names = MEMBER_TOOL_SCHEMAS.map((t) => t.name).sort()
  assertEquals(names, ['add_comment', 'get_attachment_url', 'get_project', 'get_project_map', 'get_task', 'list_projects', 'list_tasks', 'read_attachment', 'search_tasks'])
  assertEquals(Object.keys(MEMBER_TOOL_HANDLERS).sort(), names)
  const db = await fixture()
  const caller = await me(db)
  for (const tool of ['update_task', 'update_task_status', 'archive_comment', 'delete_attachment', 'purge_task']) {
    const out = await handleMemberRequest(db as never, caller, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { task: 'MINE-1' } } })
    assertEquals((out.body as { error: { code: number } }).error.code, -32602)
  }
  // Without a grant the granted tools are not listed, and refuse with a pointer to the request form.
  const list = await handleMemberRequest(db as never, caller, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assertEquals((list.body as { result: { tools: unknown[] } }).result.tools.length, 9)
  for (const [tool, args] of [['create_task', { project: 'MINE', title: 'x' }], ['set_task_status', { task: 'MINE-1', status: 'done' }]] as const) {
    const out = await handleMemberRequest(db as never, caller, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool, arguments: args } })
    const result = (out.body as { result: { isError: boolean; content: { text: string }[] } }).result
    assertEquals(result.isError, true)
    assert(result.content[0].text.includes('Operations page'))
  }
  assertEquals(db.rpcCalls.length, 0)
})

async function withGrant(scope: string, project = MINE, status = 'approved') {
  const db = await fixture()
  db.tables.member_mcp_grants = [{ profile_id: ME, project_id: project, scope, status }]
  db.rpcHandlers.member_mcp_create_task = (p) => ({ data: { id: 'new-id', key: 'MINE-9', title: p.p_title, status: 'todo' }, error: null })
  db.rpcHandlers.member_mcp_set_task_status = (p) => ({ data: { key: 'MINE-1', status: p.p_status, changed: true, via: 'update' }, error: null })
  db.rpcHandlers.find_possible_duplicates = () => ({ data: [], error: null })
  return { db, caller: await me(db) }
}

const callTool = (db: FakeAdmin, caller: Caller, name: string, args: Record<string, unknown>) =>
  handleMemberRequest(db as never, caller, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } })
    .then((o) => (o.body as { result: { isError: boolean; content: { text: string }[] } }).result)

Deno.test('an approved grant lists only its tool and acts as the person, via the SQL function', async () => {
  const { db, caller } = await withGrant('create_task')
  const list = await handleMemberRequest(db as never, caller, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const names = (list.body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)
  assert(names.includes('create_task'))
  assert(!names.includes('set_task_status'))

  const out = await callTool(db, caller, 'create_task', { project: 'MINE', title: 'New thing', assignee_email: 'bob@x.io' })
  assertEquals(out.isError, false)
  const call = db.rpcCalls.find((c) => c.fn === 'member_mcp_create_task')!
  assertEquals([call.params.p_actor, call.params.p_project, call.params.p_assignee], [ME, MINE, BOB])
  assertEquals(db.tables.agent_audit_log.at(-1)!.action_type, 'member_create_task')

  // The grant does not carry over to status changes.
  const status = await callTool(db, caller, 'set_task_status', { task: 'MINE-1', status: 'done' })
  assertEquals(status.isError, true)
})

Deno.test('pending, declined and other-project grants give nothing', async () => {
  for (const [status, project] of [['pending', MINE], ['declined', MINE], ['revoked', MINE], ['approved', OTHER]] as const) {
    const { db, caller } = await withGrant('change_status', project, status)
    const out = await callTool(db, caller, 'set_task_status', { task: 'MINE-1', status: 'done' })
    assertEquals(out.isError, true, `${status} in ${project}`)
    assertEquals(db.rpcCalls.filter((c) => c.fn === 'member_mcp_set_task_status').length, 0)
  }
})

Deno.test('set_task_status: no archive/trash, assignee must be a member, SQL guard wording', async () => {
  const { db, caller } = await withGrant('change_status')
  for (const status of ['archived', 'deleted']) {
    assertEquals((await callTool(db, caller, 'set_task_status', { task: 'MINE-1', status })).isError, true)
  }
  db.rpcHandlers.member_mcp_set_task_status = () => ({ data: null, error: { message: 'universal_task_status: only an admin can change the status of a shared task' } })
  const shared = await callTool(db, caller, 'set_task_status', { task: 'MINE-1', status: 'done' })
  assert(shared.content[0].text.includes('several assignees'))

  const c = await withGrant('create_task')
  const bad = await callTool(c.db, c.caller, 'create_task', { project: 'MINE', title: 'x', assignee_email: 'stranger@x.io' })
  assert(bad.content[0].text.includes('not a member'))
})

Deno.test('add_comment: authored by the caller, mentions put in front, audited without agent_name', async () => {
  const db = await fixture()
  const caller = await me(db)
  const out = await MEMBER_TOOL_HANDLERS.add_comment(db as never, caller, { task: 'MINE-1', body: 'Done: PR #12', mention_emails: ['BOB@x.io'] }) as { task_key: string; mentioned_count: number }
  assertEquals(out.task_key, 'MINE-1')
  assertEquals(out.mentioned_count, 1)
  const comment = db.tables.task_comments[0]
  assertEquals(comment.author_id, ME)
  assertEquals(comment.body, '@Bob Builder\nDone: PR #12')
  const audit = db.tables.agent_audit_log[0]
  assertEquals([audit.agent_type, audit.agent_name, audit.action_type, audit.agent_profile_id], ['mcp', undefined, 'member_add_comment', ME])
  // Bob is mentioned → one "mentioned you", not also "commented on".
  assertEquals(db.tables.notifications.map((n) => [n.profile_id, n.title]), [[BOB, 'Me Myself mentioned you']])
  // The task itself is untouched.
  assertEquals(db.updated.filter((u) => u.table === 'tasks').length, 0)
})

Deno.test('add_comment refuses non-members as mentions, archived tasks, and floods', async () => {
  const db = await fixture()
  const caller = await me(db)
  await assertRejects(() => MEMBER_TOOL_HANDLERS.add_comment(db as never, caller, { task: 'MINE-1', body: 'x', mention_emails: ['stranger@x.io'] }), ToolError, 'Not members')
  await assertRejects(() => MEMBER_TOOL_HANDLERS.add_comment(db as never, caller, { task: 'MINE-2', body: 'x' }), ToolError, 'archived')
  for (let i = 0; i < 30; i++) db.tables.agent_audit_log.push({ agent_profile_id: ME, action_type: 'member_add_comment', created_at: new Date().toISOString() })
  await assertRejects(() => MEMBER_TOOL_HANDLERS.add_comment(db as never, caller, { task: 'MINE-1', body: 'x' }), ToolError, 'limit')
})

Deno.test('files go through file_gate as the person, channel app', async () => {
  const db = await fixture()
  const caller = await me(db)
  const path = `${MINE}/${TASK}/${BOB}/1-a.txt`
  db.rpcHandlers.file_gate = (p) =>
    p.p_channel === 'app' && p.p_actor === ME && p.p_path === path
      ? { data: { ok: true, bucket: 'attachments', name: 'a.txt', mime_type: 'text/plain', size_bytes: 2 }, error: null }
      : { data: { ok: false }, error: null }
  db.files.set(`attachments/${path}`, new TextEncoder().encode('hi'))
  const file = await MEMBER_TOOL_HANDLERS.read_attachment(db as never, caller, { path, agent_name: 'codex' })
  const content = fileToContent(file as never)
  assertEquals(content[1], { type: 'text', text: 'hi' })
  assertEquals(db.rpcCalls[0].params.p_agent, 'member-mcp:codex')
  await assertRejects(() => MEMBER_TOOL_HANDLERS.read_attachment(db as never, caller, { path: `${OTHER}/${FOREIGN_TASK}/x/1-b.txt` }), ToolError, 'not available')
})

Deno.test('mention parsing matches the app rule', () => {
  const members = [{ id: '1', full_name: 'Anna', email: 'a@x' }, { id: '2', full_name: 'Anna Smith', email: 's@x' }]
  assertEquals(mentionedIdsInBody('hi @Anna Smith', members), ['2'])
  assertEquals(mentionedIdsInBody('hi @Anna, ok', members), ['1'])
})
