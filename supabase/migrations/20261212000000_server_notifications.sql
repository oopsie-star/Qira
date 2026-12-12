-- Task notifications move to the server.
--
-- Until now the browser of whoever acted fanned notifications out (in-app
-- rows + a call to send-task-notification for email/Telegram). That lost
-- messages whenever the tab closed or the network blinked, picked the wrong
-- audience when the task belonged to a project other than the active one,
-- and never fired at all for writes made outside the app (MCP, imports).
--
-- Now the database records what happened, whoever did it:
--   tasks insert          -> 'task_created'  (assignees learn the task is theirs)
--   tasks update          -> 'task_updated'  (status, assignees, title,
--                                             description, new attachments)
--   task_comments insert  -> 'comment_created' (reply target, mentioned people,
--                                             author/assignees/thread, super admins)
-- into notification_outbox. The edge function notify-dispatch decides who
-- gets what, sends in-app + Telegram + email, and records each delivery in
-- notification_deliveries, so "it never came" can be answered from a table.
--
-- Updates are held for a minute and merged per task + actor, so a burst of
-- edits becomes one message ("status: To do -> In progress; description
-- extended") instead of five.
--
-- Who acted: auth.uid() for signed-in users. Edge functions write as the
-- service role; they name the person in the x-qira-actor (uuid) or
-- x-qira-actor-email request header, which is trusted only for the service
-- role. x-qira-notify: off (service role only) keeps bulk writes such as a
-- Jira import silent.
--
-- Nothing here may ever fail the write that caused it: every trigger body
-- swallows its own errors (raised as warnings).

-- ── Replies ───────────────────────────────────────────────────────────────
-- Self-reference only: no second FK from task_comments to profiles, so the
-- task_comments_author_id_fkey embeds stay unambiguous.
alter table public.task_comments
  add column if not exists reply_to_comment_id uuid references public.task_comments(id) on delete set null;

create index if not exists task_comments_reply_to_idx
  on public.task_comments (reply_to_comment_id) where reply_to_comment_id is not null;

create or replace function public.task_comments_check_reply_target()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.reply_to_comment_id is null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.reply_to_comment_id is not distinct from old.reply_to_comment_id then
      return new;
    end if;
  end if;
  if not exists (select 1 from public.task_comments c
                  where c.id = new.reply_to_comment_id and c.task_id = new.task_id) then
    raise exception 'a reply must answer a comment on the same task' using errcode = '22023';
  end if;
  return new;
end;
$$;

drop trigger if exists task_comments_check_reply_target on public.task_comments;
create trigger task_comments_check_reply_target
  before insert or update of reply_to_comment_id on public.task_comments
  for each row execute function public.task_comments_check_reply_target();

-- ── Outbox and delivery log ───────────────────────────────────────────────
-- No foreign keys to tasks/comments: an event outlives a purged task (the
-- dispatcher then marks it skipped), and an FK here would also add embed
-- candidates to tasks.
create table if not exists public.notification_outbox (
  id            uuid primary key default gen_random_uuid(),
  event_type    text not null check (event_type in ('task_created', 'task_updated', 'comment_created')),
  project_id    uuid not null,
  task_id       uuid,
  comment_id    uuid,
  actor_id      uuid,
  payload       jsonb not null default '{}'::jsonb,
  status        text not null default 'pending'
                check (status in ('pending', 'processing', 'retry', 'sent', 'partial', 'failed', 'skipped')),
  attempts      int not null default 0,
  deliver_after timestamptz not null default now(),
  locked_at     timestamptz,
  processed_at  timestamptz,
  last_error    text,
  created_at    timestamptz not null default now()
);

create index if not exists notification_outbox_due_idx
  on public.notification_outbox (deliver_after) where status in ('pending', 'retry', 'processing');
create index if not exists notification_outbox_task_idx on public.notification_outbox (task_id, created_at desc);

create table if not exists public.notification_deliveries (
  id          uuid primary key default gen_random_uuid(),
  outbox_id   uuid not null references public.notification_outbox(id) on delete cascade,
  profile_id  uuid not null,
  channel     text not null check (channel in ('app', 'telegram', 'email')),
  kind        text not null,
  status      text not null check (status in ('sent', 'failed', 'skipped')),
  detail      text,
  created_at  timestamptz not null default now(),
  unique (outbox_id, profile_id, channel)
);

create index if not exists notification_deliveries_profile_idx on public.notification_deliveries (profile_id, created_at desc);

alter table public.notification_outbox enable row level security;
alter table public.notification_deliveries enable row level security;

-- Readable by super admins (debugging "it never came"); written only by the
-- service role (dispatcher) and the security-definer triggers below.
drop policy if exists notification_outbox_admin_read on public.notification_outbox;
create policy notification_outbox_admin_read on public.notification_outbox
  for select using (public.is_admin());

drop policy if exists notification_deliveries_admin_read on public.notification_deliveries;
create policy notification_deliveries_admin_read on public.notification_deliveries
  for select using (public.is_admin());

-- ── Who acted, and whether to stay silent ─────────────────────────────────
create or replace function public.notification_request_header(p_name text)
returns text
language sql
stable
as $$
  select nullif(btrim(coalesce(nullif(current_setting('request.headers', true), ''), '{}')::json ->> p_name), '');
$$;

create or replace function public.notification_actor()
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_header text;
  v_actor  uuid;
begin
  if auth.uid() is not null then
    return auth.uid();
  end if;
  if coalesce(auth.role(), '') <> 'service_role' then
    return null;
  end if;

  v_header := public.notification_request_header('x-qira-actor');
  if v_header ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return v_header::uuid;
  end if;

  v_header := public.notification_request_header('x-qira-actor-email');
  if v_header is not null then
    select id into v_actor from public.profiles where lower(email) = lower(v_header) limit 1;
    return v_actor;
  end if;
  return null;
end;
$$;

create or replace function public.notifications_suppressed()
returns boolean
language sql
stable
as $$
  select coalesce(auth.role(), '') = 'service_role'
     and lower(coalesce(public.notification_request_header('x-qira-notify'), '')) = 'off';
$$;

-- ── Waking the dispatcher ─────────────────────────────────────────────────
-- URL and shared secret live in Vault (set once at deploy, never in git):
--   qira_notify_dispatch_url    -> https://<ref>.supabase.co/functions/v1/notify-dispatch
--   qira_notify_dispatch_secret -> same value as the function's NOTIFY_DISPATCH_SECRET
-- Missing either: no call is made, events wait in the outbox.
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

create or replace function public.kick_notification_dispatch()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_url    text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'qira_notify_dispatch_url' limit 1;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'qira_notify_dispatch_secret' limit 1;
  if v_url is null or v_secret is null then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-qira-dispatch-secret', v_secret),
    timeout_milliseconds := 60000
  );
exception when others then
  raise warning 'kick_notification_dispatch: %', sqlerrm;
end;
$$;

revoke all on function public.kick_notification_dispatch() from public, anon, authenticated;

create or replace function public.kick_notification_dispatch_if_due()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1 from public.notification_outbox
     where (status in ('pending', 'retry') and deliver_after <= now())
        or (status = 'processing' and locked_at < now() - interval '5 minutes')
  ) then
    perform public.kick_notification_dispatch();
  end if;
end;
$$;

revoke all on function public.kick_notification_dispatch_if_due() from public, anon, authenticated;

create or replace function public.notification_outbox_after_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from inserted where deliver_after <= now()) then
    perform public.kick_notification_dispatch();
  end if;
  return null;
end;
$$;

drop trigger if exists notification_outbox_kick on public.notification_outbox;
create trigger notification_outbox_kick
  after insert on public.notification_outbox
  referencing new table as inserted
  for each statement execute function public.notification_outbox_after_insert();

-- ── Claiming work (dispatcher only) ───────────────────────────────────────
create or replace function public.claim_notification_outbox(p_limit int default 25)
returns setof public.notification_outbox
language sql
security definer
set search_path = public
as $$
  update public.notification_outbox o
     set status = 'processing', attempts = o.attempts + 1, locked_at = now()
   where o.id in (
     select id from public.notification_outbox
      where ((status in ('pending', 'retry') and deliver_after <= now())
          or (status = 'processing' and locked_at < now() - interval '5 minutes'))
        and attempts < 6
      order by created_at
      limit greatest(1, least(coalesce(p_limit, 25), 100))
      for update skip locked
   )
  returning o.*;
$$;

revoke all on function public.claim_notification_outbox(int) from public, anon, authenticated;
grant execute on function public.claim_notification_outbox(int) to service_role;

-- ── Event triggers ────────────────────────────────────────────────────────
create or replace function public.notify_task_created()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assignees uuid[];
begin
  if public.notifications_suppressed() then
    return null;
  end if;
  v_assignees := public.task_assignee_list(new.assignee_id, new.assignee_ids);
  if cardinality(v_assignees) = 0 then
    return null;
  end if;
  insert into public.notification_outbox (event_type, project_id, task_id, actor_id, payload)
  values ('task_created', new.project_id, new.id, coalesce(public.notification_actor(), new.reporter_id),
          jsonb_build_object('assignees', to_jsonb(v_assignees)));
  return null;
exception when others then
  raise warning 'notify_task_created: %', sqlerrm;
  return null;
end;
$$;

create or replace function public.notify_task_updated()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payload   jsonb := '{}'::jsonb;
  v_before    uuid[];
  v_after     uuid[];
  v_added     text[];
  v_actor     uuid;
  v_existing  public.notification_outbox%rowtype;
  v_merged    jsonb;
  v_field     text;
begin
  if public.notifications_suppressed() then
    return null;
  end if;

  if new.status is distinct from old.status then
    v_payload := v_payload || jsonb_build_object('status_before', old.status, 'status_after', new.status);
  end if;

  v_before := public.task_assignee_list(old.assignee_id, old.assignee_ids);
  v_after  := public.task_assignee_list(new.assignee_id, new.assignee_ids);
  if not (v_before @> v_after and v_after @> v_before) then
    v_payload := v_payload || jsonb_build_object('assignees_before', to_jsonb(v_before), 'assignees_after', to_jsonb(v_after));
  end if;

  if new.title is distinct from old.title then
    v_payload := v_payload || jsonb_build_object('title_before', old.title, 'title_after', new.title);
  end if;

  if new.description is distinct from old.description then
    v_payload := v_payload || jsonb_build_object(
      'description_before', left(coalesce(old.description, ''), 20000),
      'description_after',  left(coalesce(new.description, ''), 20000));
  end if;

  -- New paths only: a file restored from the archive (it was in
  -- archived_attachments) is not news.
  select coalesce(array_agg(p), '{}') into v_added
    from unnest(coalesce(new.attachments, '{}')) p
   where not (p = any(coalesce(old.attachments, '{}')))
     and not (p = any(coalesce(old.archived_attachments, '{}')));
  if cardinality(v_added) > 0 then
    v_payload := v_payload || jsonb_build_object('attachments_added', to_jsonb(v_added));
  end if;

  if v_payload = '{}'::jsonb then
    return null;
  end if;

  v_actor := public.notification_actor();

  -- Merge into the same actor's still-waiting event for this task.
  select * into v_existing
    from public.notification_outbox
   where event_type = 'task_updated' and task_id = new.id
     and actor_id is not distinct from v_actor
     and status = 'pending' and attempts = 0
   order by created_at desc
   limit 1
   for update skip locked;

  if found then
    v_merged := v_existing.payload;
    foreach v_field in array array['status', 'assignees', 'title', 'description'] loop
      if v_payload ? (v_field || '_before') then
        if not v_merged ? (v_field || '_before') then
          v_merged := v_merged || jsonb_build_object(v_field || '_before', v_payload -> (v_field || '_before'));
        end if;
        v_merged := v_merged || jsonb_build_object(v_field || '_after', v_payload -> (v_field || '_after'));
      end if;
    end loop;
    if v_payload ? 'attachments_added' then
      v_merged := v_merged || jsonb_build_object('attachments_added',
        (select coalesce(jsonb_agg(distinct x), '[]'::jsonb)
           from jsonb_array_elements_text(coalesce(v_merged -> 'attachments_added', '[]'::jsonb) || (v_payload -> 'attachments_added')) x));
    end if;
    update public.notification_outbox set payload = v_merged where id = v_existing.id;
  else
    insert into public.notification_outbox (event_type, project_id, task_id, actor_id, payload, deliver_after)
    values ('task_updated', new.project_id, new.id, v_actor, v_payload, now() + interval '1 minute');
  end if;
  return null;
exception when others then
  raise warning 'notify_task_updated: %', sqlerrm;
  return null;
end;
$$;

create or replace function public.notify_comment_created()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.notifications_suppressed() then
    return null;
  end if;
  insert into public.notification_outbox (event_type, project_id, task_id, comment_id, actor_id, payload)
  values ('comment_created', new.project_id, new.task_id, new.id, new.author_id,
          jsonb_build_object('comment_type', new.comment_type));
  return null;
exception when others then
  raise warning 'notify_comment_created: %', sqlerrm;
  return null;
end;
$$;

drop trigger if exists tasks_notify_created on public.tasks;
create trigger tasks_notify_created
  after insert on public.tasks
  for each row execute function public.notify_task_created();

drop trigger if exists tasks_notify_updated on public.tasks;
create trigger tasks_notify_updated
  after update of status, assignee_id, assignee_ids, title, description, attachments on public.tasks
  for each row execute function public.notify_task_updated();

drop trigger if exists task_comments_notify_created on public.task_comments;
create trigger task_comments_notify_created
  after insert on public.task_comments
  for each row execute function public.notify_comment_created();

-- ── Schedules ─────────────────────────────────────────────────────────────
-- Every minute: deliver held updates and retries. Daily: keep 60 days of log.
select cron.schedule('qira-notify-dispatch', '* * * * *', $$select public.kick_notification_dispatch_if_due()$$);
select cron.schedule('qira-notify-cleanup', '17 3 * * *',
  $$delete from public.notification_outbox where created_at < now() - interval '60 days'$$);
