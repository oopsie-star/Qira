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
      'Add a comment to a live task, as the person this token belongs to — the only change this server can make. Use it to report work: what was done (with links to the PR / commit / branch), what is left or blocked, and whom it concerns (mention_emails — they get notified). Show the text to your human and get their OK before posting; one summary per piece of work, not a running log. You cannot change the task itself (status, description, assignee): if it needs changing, say so in the comment.',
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

export const MEMBER_INSTRUCTIONS =
  'Qira, personal access. You act as one person, in the projects they are a member of. You can READ tasks, comments, attachments and the project map, and ADD COMMENTS. You cannot create, edit, move, close or delete anything — do not look for a way to.\n' +
  'Typical flow: list_projects → search_tasks / list_tasks → get_task (requirements are in the description; read all comments if truncated) → read_attachment for small files, get_attachment_url + curl for files you need on disk → do the work outside Qira → add_comment with what was done, links (PR/commit), what is left, and mention_emails for whom it concerns. Get your human\'s OK on the comment text before posting.'
