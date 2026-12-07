-- Extra write rights for personal MCP access (mcp-member), granted one by one.
--
-- By default a personal MCP token reads and comments (20261206000000). An
-- employee may ASK for more in one project — create tasks, change task
-- status — with a reason; a super admin approves or declines each request,
-- and can revoke an approved one at any time.
--
-- The writes themselves run as that person: the two member_mcp_* functions
-- below set request.jwt.claims for the transaction, so auth.uid() is the
-- employee and every existing rule applies exactly as in the app — project
-- membership, no viewers, the shared-task status guard, take_in_work /
-- return_to_todo with their comments, automations and lifecycle triggers.
-- A grant is checked again inside each function, not only in the edge code.
--
-- Additive only: new table, new functions; nothing existing is changed.

create table if not exists public.member_mcp_grants (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  scope text not null check (scope in ('create_task', 'change_status')),
  status text not null default 'pending' check (status in ('pending', 'approved', 'declined', 'revoked', 'withdrawn')),
  reason text not null check (char_length(btrim(reason)) between 20 and 2000),
  requested_at timestamptz not null default now(),
  -- "who decided": stamp columns without FKs (see CLAUDE.md on profiles embeds)
  decided_by uuid,
  decided_at timestamptz,
  decision_note text check (decision_note is null or char_length(decision_note) <= 1000)
);

create index if not exists member_mcp_grants_profile_idx on public.member_mcp_grants (profile_id);
create index if not exists member_mcp_grants_pending_idx on public.member_mcp_grants (status) where status = 'pending';
-- At most one open (pending or approved) grant per person, project and right.
create unique index if not exists member_mcp_grants_open_uniq
  on public.member_mcp_grants (profile_id, project_id, scope) where status in ('pending', 'approved');

alter table public.member_mcp_grants enable row level security;

drop policy if exists member_mcp_grants_read on public.member_mcp_grants;
create policy member_mcp_grants_read on public.member_mcp_grants
  for select to authenticated
  using (profile_id = auth.uid() or public.is_admin());

revoke all on public.member_mcp_grants from anon, authenticated;
grant select on public.member_mcp_grants to authenticated;
grant select, insert, update, delete on public.member_mcp_grants to service_role;

-- ── asking, deciding ───────────────────────────────────────────────────────

create or replace function public.request_member_mcp_grant(p_project uuid, p_scopes text[], p_reason text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_reason text := btrim(coalesce(p_reason, ''));
  v_scope text;
  v_created text[] := '{}';
  v_skipped text[] := '{}';
begin
  if v_uid is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  if not exists (select 1 from public.project_members pm
                  where pm.project_id = p_project and pm.profile_id = v_uid and pm.project_role <> 'viewer') then
    raise exception 'Only a project member (not a viewer) can ask for write access in this project.' using errcode = '42501';
  end if;
  if char_length(v_reason) < 20 then
    raise exception 'Explain why you need it — at least 20 characters.' using errcode = '22023';
  end if;
  if p_scopes is null or cardinality(p_scopes) = 0 then
    raise exception 'Choose at least one right.' using errcode = '22023';
  end if;

  foreach v_scope in array (select array_agg(distinct s) from unnest(p_scopes) s) loop
    if v_scope not in ('create_task', 'change_status') then
      raise exception 'Unknown right: %', v_scope using errcode = '22023';
    end if;
    if exists (select 1 from public.member_mcp_grants g
                where g.profile_id = v_uid and g.project_id = p_project and g.scope = v_scope
                  and g.status in ('pending', 'approved')) then
      v_skipped := v_skipped || v_scope;
    else
      insert into public.member_mcp_grants (profile_id, project_id, scope, reason)
      values (v_uid, p_project, v_scope, v_reason);
      v_created := v_created || v_scope;
    end if;
  end loop;

  return jsonb_build_object('requested', to_jsonb(v_created), 'already_open', to_jsonb(v_skipped));
end;
$$;

revoke all on function public.request_member_mcp_grant(uuid, text[], text) from public, anon;
grant execute on function public.request_member_mcp_grant(uuid, text[], text) to authenticated;

-- p_decision: 'approve' | 'decline' (pending only) | 'revoke' (approved only).
create or replace function public.decide_member_mcp_grant(p_id uuid, p_decision text, p_note text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_row public.member_mcp_grants;
  v_new text;
begin
  if not public.is_admin() then
    raise exception 'Only a super admin decides on MCP write access.' using errcode = '42501';
  end if;
  select * into v_row from public.member_mcp_grants where id = p_id for update;
  if not found then
    raise exception 'request not found' using errcode = 'P0002';
  end if;

  v_new := case
    when p_decision = 'approve' and v_row.status = 'pending' then 'approved'
    when p_decision = 'decline' and v_row.status = 'pending' then 'declined'
    when p_decision = 'revoke' and v_row.status = 'approved' then 'revoked'
  end;
  if v_new is null then
    raise exception 'Cannot % a request that is %.', p_decision, v_row.status using errcode = '55000';
  end if;

  update public.member_mcp_grants
     set status = v_new, decided_by = auth.uid(), decided_at = now(),
         decision_note = nullif(left(btrim(coalesce(p_note, '')), 1000), '')
   where id = p_id
  returning * into v_row;

  return jsonb_build_object('id', v_row.id, 'status', v_row.status, 'profile_id', v_row.profile_id,
                            'project_id', v_row.project_id, 'scope', v_row.scope);
end;
$$;

revoke all on function public.decide_member_mcp_grant(uuid, text, text) from public, anon;
grant execute on function public.decide_member_mcp_grant(uuid, text, text) to authenticated;

-- The requester takes back their own pending or approved grant.
create or replace function public.withdraw_member_mcp_grant(p_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update public.member_mcp_grants
     set status = 'withdrawn', decided_at = now(), decided_by = auth.uid()
   where id = p_id and profile_id = auth.uid() and status in ('pending', 'approved');
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke all on function public.withdraw_member_mcp_grant(uuid) from public, anon;
grant execute on function public.withdraw_member_mcp_grant(uuid) to authenticated;

-- ── acting as the person (service_role only: the mcp-member edge function) ──

create or replace function public.member_mcp_act_as(p_actor uuid, p_project uuid, p_scope text)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.member_mcp_grants g
                  where g.profile_id = p_actor and g.project_id = p_project and g.scope = p_scope and g.status = 'approved') then
    raise exception 'No approved % right in this project.', p_scope using errcode = '42501';
  end if;
  -- From here on, for this transaction only, auth.uid() is the person.
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_actor, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', p_actor::text, true);
  if not exists (select 1 from public.project_members pm
                  where pm.project_id = p_project and pm.profile_id = p_actor and pm.project_role <> 'viewer')
     and not public.is_admin() then
    raise exception 'Not a project member (or a viewer).' using errcode = '42501';
  end if;
end;
$$;

revoke all on function public.member_mcp_act_as(uuid, uuid, text) from public, anon, authenticated;

create or replace function public.member_mcp_create_task(
  p_actor uuid,
  p_project uuid,
  p_title text,
  p_description text,
  p_issue_type text,
  p_priority text,
  p_assignee uuid,
  p_epic uuid,
  p_sprint uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_task public.tasks;
  v_title text := btrim(coalesce(p_title, ''));
begin
  perform public.member_mcp_act_as(p_actor, p_project, 'create_task');

  if char_length(v_title) = 0 then
    raise exception 'title is required' using errcode = '22023';
  end if;
  if p_assignee is not null and not exists (select 1 from public.project_members pm where pm.project_id = p_project and pm.profile_id = p_assignee) then
    raise exception 'The assignee is not a member of this project.' using errcode = '22023';
  end if;
  if p_epic is not null and not exists (select 1 from public.epics e where e.id = p_epic and e.project_id = p_project) then
    raise exception 'Epic not found in this project.' using errcode = '22023';
  end if;
  if p_sprint is not null and not exists (select 1 from public.sprints s where s.id = p_sprint and s.project_id = p_project) then
    raise exception 'Sprint not found in this project.' using errcode = '22023';
  end if;

  insert into public.tasks (project_id, title, description, status, issue_type, priority, labels, attachments,
                            assignee_id, reporter_id, epic_id, sprint_id)
  values (p_project, v_title, coalesce(p_description, ''), 'todo', coalesce(p_issue_type, 'task'), coalesce(p_priority, 'medium'),
          '{}', '{}', p_assignee, p_actor, p_epic, p_sprint)
  returning * into v_task;

  insert into public.task_activities (project_id, task_id, actor_id, activity_type, message)
  values (p_project, v_task.id, p_actor, 'task_created', 'Issue created');

  return jsonb_build_object('id', v_task.id, 'key', v_task.key, 'title', v_task.title, 'status', v_task.status,
                            'epic_id', v_task.epic_id, 'assignee_id', v_task.assignee_id, 'reporter_id', v_task.reporter_id);
end;
$$;

revoke all on function public.member_mcp_create_task(uuid, uuid, text, text, text, text, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.member_mcp_create_task(uuid, uuid, text, text, text, text, uuid, uuid, uuid) to service_role;

-- Status changes the way the app makes them: To do → In progress by the
-- assignee (or anyone, on an unassigned task) is "take into work" with a
-- comment; In progress → To do needs a reason; anything else is a plain
-- update that the shared-task guard and lifecycle triggers see as the person.
-- Archive and trash are not reachable here.
create or replace function public.member_mcp_set_task_status(p_actor uuid, p_task uuid, p_status text, p_comment text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_task public.tasks;
  v_assignees uuid[];
  v_result jsonb;
begin
  select * into v_task from public.tasks where id = p_task;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  perform public.member_mcp_act_as(p_actor, v_task.project_id, 'change_status');

  if p_status not in ('todo', 'in_progress', 'done', 'cancelled') then
    raise exception 'Status must be one of: todo, in_progress, done, cancelled.' using errcode = '22023';
  end if;
  if v_task.status in ('archived', 'deleted') then
    raise exception '% is archived.', v_task.key using errcode = '55000';
  end if;
  if v_task.status = p_status then
    return jsonb_build_object('key', v_task.key, 'status', v_task.status, 'changed', false);
  end if;

  v_assignees := public.task_assignee_list(v_task.assignee_id, v_task.assignee_ids);

  if v_task.status = 'todo' and p_status = 'in_progress'
     and (p_actor = any(v_assignees) or (cardinality(v_assignees) = 0 and v_task.assignee_placeholder_id is null)) then
    v_result := public.take_in_work(p_task, p_comment);
    return v_result || jsonb_build_object('changed', true, 'via', 'take_in_work');
  end if;

  if v_task.status = 'in_progress' and p_status = 'todo' then
    v_result := public.return_to_todo(p_task, p_comment, p_actor);
    return v_result || jsonb_build_object('changed', true, 'via', 'return_to_todo');
  end if;

  update public.tasks set status = p_status where id = p_task;

  insert into public.task_activities (project_id, task_id, actor_id, activity_type, message)
  values (v_task.project_id, p_task, p_actor, 'task_updated', 'Status changed from ' || v_task.status || ' to ' || p_status);

  return jsonb_build_object('key', v_task.key, 'status', p_status, 'previous_status', v_task.status, 'changed', true, 'via', 'update');
end;
$$;

revoke all on function public.member_mcp_set_task_status(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.member_mcp_set_task_status(uuid, uuid, text, text) to service_role;
