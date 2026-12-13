import { assert, assertEquals } from 'jsr:@std/assert@1'

import {
  describeTextChange,
  type Person,
  planCommentCreated,
  planTaskCreated,
  planTaskUpdated,
  telegramText,
} from './plan.ts'

const ADMIN = 'a0000000-0000-0000-0000-000000000001'
const AUTHOR = 'a0000000-0000-0000-0000-000000000002'
const DEV = 'a0000000-0000-0000-0000-000000000003'
const QA = 'a0000000-0000-0000-0000-000000000004'
const OUTSIDER = 'a0000000-0000-0000-0000-000000000005'
const AGENT = 'a0000000-0000-0000-0000-000000000006'

const people: Person[] = [
  { id: ADMIN, full_name: 'Super Admin', email: 'admin@x', role: 'admin' },
  { id: AUTHOR, full_name: 'Анна Автор', email: 'anna@x', role: 'user' },
  { id: DEV, full_name: 'Дима Разработчик', email: 'dima@x', role: 'user' },
  { id: QA, full_name: 'Катя QA', email: 'katya@x', role: 'user' },
  { id: OUTSIDER, full_name: 'Бывший участник', email: 'old@x', role: 'user' },
  { id: AGENT, full_name: 'MCP Agent', email: 'agent@x', role: 'user', is_agent: true },
]
const byId = new Map(people.map((p) => [p.id, p]))
const members = people.filter((p) => [AUTHOR, DEV, QA, AGENT].includes(p.id))

function ctx(overrides: Partial<{ assignee_ids: string[]; reporter_id: string }> = {}) {
  return {
    task: {
      id: 't1', key: 'TEST-7', title: 'Починить вход', project_id: 'p1',
      reporter_id: overrides.reporter_id ?? AUTHOR, assignee_id: null,
      assignee_ids: overrides.assignee_ids ?? [DEV],
    },
    project: { id: 'p1', key: 'TEST', name: 'Тестовый' },
    members,
    superAdmins: [byId.get(ADMIN)!],
    people: byId,
  }
}

const recipients = (plan: { messages: { profileId: string; kind: string }[] }) =>
  plan.messages.map((m) => [m.profileId, m.kind]).sort()

Deno.test('a new task reaches its assignees, not the person who made it', () => {
  const plan = planTaskCreated({ ...ctx({ assignee_ids: [DEV, AUTHOR] }), actor: byId.get(AUTHOR)! }, AUTHOR)
  assertEquals(recipients(plan), [[DEV, 'assigned']])
  assert(plan.messages[0].body.includes('Проект: Тестовый'))
})

Deno.test('status change: author and assignees, not the actor', () => {
  const plan = planTaskUpdated({ ...ctx(), actor: byId.get(DEV)! }, DEV, { status_before: 'todo', status_after: 'in_progress' })
  assertEquals(recipients(plan), [[AUTHOR, 'task_changed']])
  assert(plan.messages[0].body.includes('Статус: К выполнению → В работе'))
})

Deno.test('status changed and changed back within the merge window: nothing to say', () => {
  const plan = planTaskUpdated({ ...ctx(), actor: byId.get(DEV)! }, DEV, { status_before: 'todo', status_after: 'todo' })
  assertEquals(plan.messages, [])
})

Deno.test('reassignment: new assignee gets the task, removed one is told, author sees the change', () => {
  const plan = planTaskUpdated(
    { ...ctx({ assignee_ids: [QA] }), actor: byId.get(ADMIN)! },
    ADMIN,
    { assignees_before: [DEV], assignees_after: [QA] },
  )
  assertEquals(recipients(plan), [[AUTHOR, 'task_changed'], [DEV, 'unassigned'], [QA, 'assigned']])
  const authorMsg = plan.messages.find((m) => m.profileId === AUTHOR)!
  assert(authorMsg.body.includes('назначены Катя QA'))
  assert(authorMsg.body.includes('сняты Дима Разработчик'))
})

Deno.test('description extended: the added text is quoted', () => {
  const plan = planTaskUpdated({ ...ctx(), actor: byId.get(AUTHOR)! }, AUTHOR, {
    description_before: 'Шаги: открыть форму.',
    description_after: 'Шаги: открыть форму.\nОжидание: вход за 2 секунды.',
  })
  assertEquals(recipients(plan), [[DEV, 'task_changed']])
  assert(plan.messages[0].body.includes('Описание дополнено: «Ожидание: вход за 2 секунды.»'))
})

Deno.test('new attachment uses the recorded original name', () => {
  const path = 'p1/t1/u1/1765500000000-file.png'
  const plan = planTaskUpdated({ ...ctx(), actor: byId.get(AUTHOR)! }, AUTHOR, { attachments_added: [path] }, {
    attachmentNames: new Map([[path, 'Скриншот.png']]),
  })
  assert(plan.messages[0].body.includes('Добавлен файл: Скриншот.png'))
})

Deno.test('take-in-work status line is left to the comment', () => {
  const plan = planTaskUpdated({ ...ctx(), actor: byId.get(DEV)! }, DEV, { status_before: 'todo', status_after: 'in_progress' }, {
    statusCoveredByComment: true,
  })
  assertEquals(plan.messages, [])
})

Deno.test('people no longer in the project are never told', () => {
  const plan = planTaskUpdated(
    { ...ctx({ reporter_id: OUTSIDER }), actor: byId.get(DEV)! },
    DEV,
    { title_before: 'a', title_after: 'b' },
  )
  assertEquals(plan.messages, [])
})

function comment(over: Partial<{ author_id: string; body: string; reply_to_comment_id: string | null; comment_type: string }> = {}) {
  return {
    id: 'c2', author_id: over.author_id ?? QA, body: over.body ?? 'Не воспроизводится, нужен лог?',
    comment_type: over.comment_type ?? 'comment', reply_to_comment_id: over.reply_to_comment_id ?? null, archived_at: null,
  }
}

Deno.test('member comment: super admin gets it with the project, author and assignee get it, commenter does not', () => {
  const plan = planCommentCreated({
    ...ctx(), actor: byId.get(QA)!, comment: comment(), replyTo: null, threadAuthorIds: [QA], agentIds: new Set([AGENT]),
  })
  assertEquals(recipients(plan), [[ADMIN, 'admin_comment'], [AUTHOR, 'comment'], [DEV, 'comment']])
  const adminMsg = plan.messages.find((m) => m.profileId === ADMIN)!
  assert(adminMsg.subject.includes('Тестовый') && adminMsg.subject.includes('TEST-7'))
  assert(adminMsg.body.includes('Катя QA:'))
})

Deno.test('reply: the author of the answered comment gets a reply message (wins over thread)', () => {
  const plan = planCommentCreated({
    ...ctx(), actor: byId.get(DEV)!,
    comment: comment({ author_id: DEV, body: 'Лог приложил', reply_to_comment_id: 'c1' }),
    replyTo: { id: 'c1', author_id: AUTHOR, body: 'Пришлите лог' },
    threadAuthorIds: [AUTHOR], agentIds: new Set(),
  })
  assertEquals(recipients(plan), [[ADMIN, 'admin_comment'], [AUTHOR, 'reply']])
  assert(plan.messages.find((m) => m.profileId === AUTHOR)!.body.includes('Ваш комментарий: «Пришлите лог»'))
})

Deno.test('reply to a super admin: the admin gets the reply, not the feed copy', () => {
  const plan = planCommentCreated({
    ...ctx(), actor: byId.get(DEV)!,
    comment: comment({ author_id: DEV, body: 'Готово', reply_to_comment_id: 'c1' }),
    replyTo: { id: 'c1', author_id: ADMIN, body: 'Когда будет?' },
    threadAuthorIds: [ADMIN], agentIds: new Set(),
  })
  assertEquals(recipients(plan), [[ADMIN, 'reply'], [AUTHOR, 'comment']])
})

Deno.test('mention wins over the thread copy; super admin comments do not go to the feed', () => {
  const plan = planCommentCreated({
    ...ctx(), actor: byId.get(ADMIN)!,
    comment: comment({ author_id: ADMIN, body: '@Катя QA проверь, пожалуйста' }),
    replyTo: null, threadAuthorIds: [], agentIds: new Set(),
  })
  assertEquals(recipients(plan), [[AUTHOR, 'comment'], [DEV, 'comment'], [QA, 'mention']])
})

Deno.test('agent comments: not in the super-admin feed, marked with 🤖 for the others', () => {
  const plan = planCommentCreated({
    ...ctx(), actor: byId.get(AGENT)!, comment: comment({ author_id: AGENT }), replyTo: null, threadAuthorIds: [], agentIds: new Set(),
  })
  assertEquals(recipients(plan), [[AUTHOR, 'comment'], [DEV, 'comment']])
  assert(plan.messages[0].body.includes('🤖 MCP Agent (ИИ-агент):'))
})

Deno.test('telegram text escapes HTML from user content', () => {
  const text = telegramText({ profileId: DEV, kind: 'comment', subject: 'a <b>', body: 'x & y' }, 'https://q/x?a=1&b=2')
  assert(text.includes('a &lt;b&gt;'))
  assert(text.includes('x &amp; y'))
  assert(text.includes('href="https://q/x?a=1&amp;b=2"'))
})

Deno.test('describeTextChange covers add, remove, replace', () => {
  assertEquals(describeTextChange('', 'новое'), 'Описание добавлено: «новое»')
  assertEquals(describeTextChange('abc', ''), 'Описание очищено')
  assertEquals(describeTextChange('один два три', 'один три'), 'Из описания удалено: «два»')
  assert(describeTextChange('цвет красный', 'цвет синий').startsWith('Описание изменено'))
})
