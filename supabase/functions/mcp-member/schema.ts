// Tool list of the employee MCP server. Read tools + add_comment; nothing
// that creates, edits, moves, archives or deletes anything.

const TASK_STATUSES = ['todo', 'in_progress', 'done', 'cancelled', 'archived', 'deleted']

const AGENT_PROPERTY = {
  type: 'string',
  description: 'Which client is reading (claude-code, codex, cursor, …) — recorded in the file access log. Optional.',
}

export const MEMBER_TOOL_SCHEMAS = [
  {
    name: 'list_projects',
    description: 'List the Qira projects you (the person this token belongs to) are a member of. Call it first when you do not know the project key.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_project',
    description: "Get a project's epics, sprints (with their attachments) and members (emails — use them for mention_emails in add_comment).",
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string', description: 'Project key, e.g. "PROJ".' } },
      required: ['project'],
    },
  },
  {
    name: 'list_tasks',
    description: 'List tasks in one of your projects, optionally by status and/or assignee. Archived and deleted tasks are left out unless include_archived: true or you ask for that status by name.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project key.' },
        status: { type: 'string', enum: TASK_STATUSES },
        assignee_email: { type: 'string', description: 'Only tasks assigned (solely or jointly) to this person.' },
        include_archived: { type: 'boolean' },
      },
      required: ['project'],
    },
  },
  {
    name: 'search_tasks',
    description: 'Search tasks by key ("PROJ-42", "proj 42", "42") or text (phrase, or every word in any order, across title, description and labels). Without "project" it searches all your projects. Each result says matched_in (key | title | description).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        project: { type: 'string', description: 'Optional — one project key.' },
        include_archived: { type: 'boolean' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_task',
    description:
      'Get a task: description (the requirements), status, assignees, live comments, live attachments (path, name, type, size), links. History only with include: ["history"]. If comments_truncated.omitted > 0, call again with include: ["all_comments"] before you act on the task.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task key (e.g. "PROJ-42") or id.' },
        include: {
          type: 'array',
          items: { type: 'string', enum: ['history', 'archived', 'all_comments'] },
        },
        history_limit: { type: 'integer', description: '1–100, default 20.' },
        history_cursor: { type: 'string', description: 'history_next_cursor from the previous page.' },
        include_archived: { type: 'boolean', description: 'Same as include: ["archived"].' },
      },
      required: ['task'],
    },
  },
  {
    name: 'get_project_map',
    description: "Read the project's knowledge map: per-discipline (backend/frontend/design/qa) blocks with their linked tasks and Q&A. Useful context before writing code.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project key.' },
        discipline: { type: 'string', enum: ['backend', 'frontend', 'design', 'qa'] },
      },
      required: ['project'],
    },
  },
  {
    name: 'read_attachment',
    description:
      'Read an attachment (path from get_task / get_project) inline, up to 10MB: images come back as images, text files as text, other files as base64. For files you need on disk, or larger ones, use get_attachment_url. Every read is logged.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, agent_name: AGENT_PROPERTY },
      required: ['path'],
    },
  },
  {
    name: 'get_attachment_url',
    description:
      'Get a personal download link for an attachment, valid for 1 hour, with a ready curl command — the way to put a file on disk (designs, archives, videos, large files). Do not share the link: it opens the file as you. Every download is logged.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, agent_name: AGENT_PROPERTY },
      required: ['path'],
    },
  },
  {
    name: 'add_comment',
    description:
      'Add a comment to a live task, as the person this token belongs to. Use it to report work: what was done (with links to the PR / commit / branch), what is left or blocked, and whom it concerns (mention_emails — they get notified). Show the text to your human and get their OK before posting; one summary per piece of work, not a running log. To change the task itself (description, assignee — or status without the approved right), say so in the comment.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task key or id.' },
        body: { type: 'string', description: 'The comment text (plain text / markdown), up to 20000 characters.' },
        mention_emails: {
          type: 'array',
          items: { type: 'string' },
          description: 'Emails of project members this concerns. They are @mentioned and notified.',
        },
      },
      required: ['task', 'body'],
    },
  },
]

/** Listed only for a person with an approved grant (member_mcp_grants) in some project. */
export const GRANTED_TOOL_SCHEMAS = {
  create_task: {
    name: 'create_task',
    description:
      'Create a task, as the person this token belongs to (they become its reporter) — only in projects where a super admin approved this right for them. Requirements go in the description. Agree on the title and text with your human first. Check possible_duplicates in the answer and tell your human about them.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project key.' },
        title: { type: 'string' },
        description: { type: 'string', description: 'The requirements (markdown).' },
        issue_type: { type: 'string', enum: ['task', 'story', 'bug'] },
        priority: { type: 'string', enum: ['lowest', 'low', 'medium', 'high', 'highest'] },
        assignee_email: { type: 'string', description: 'A project member. Omit to leave unassigned.' },
        epic: { type: 'string', description: 'Epic key or title in the project.' },
        sprint: { type: 'string', description: 'Sprint name in the project.' },
      },
      required: ['project', 'title'],
    },
  },
  set_task_status: {
    name: 'set_task_status',
    description:
      'Change a task\'s status, as the person this token belongs to — only in projects where a super admin approved this right for them, and only as far as the app lets that person. todo → in_progress on your own (or an unassigned) task is "take into work": "comment" is required (at least 15 characters: what you understood, where you start). in_progress → todo also needs "comment" (why). Tasks with several assignees: only a project manager changes the status. Archive and trash are not available.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task key or id.' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'done', 'cancelled'] },
        comment: { type: 'string', description: 'Required when taking into work or returning to To do; posted on the task.' },
      },
      required: ['task', 'status'],
    },
  },
} as const

export const MEMBER_INSTRUCTIONS =
  'Qira, personal access. You act as one person, in the projects they are a member of. You can READ tasks, comments, attachments and the project map, and ADD COMMENTS. Unless extra rights are listed below, you cannot create, edit, move, close or delete anything — do not look for a way to. Editing titles/descriptions, archiving and deleting are never available here.\n' +
  'Typical flow: list_projects → search_tasks / list_tasks → get_task (requirements are in the description; read all comments if truncated) → read_attachment for small files, get_attachment_url + curl for files you need on disk → do the work outside Qira → add_comment with what was done, links (PR/commit), what is left, and mention_emails for whom it concerns. Get your human\'s OK on the comment text before posting.'
