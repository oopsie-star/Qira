-- Agent profiles are visible to everyone signed in, and marked as agents.
--
-- The operator's MCP agent (mcp-agent@nojira.internal) is a member of no
-- project, so profiles_select (self / shares a project / admin) hid it from
-- ordinary members: its comments showed with an empty author. Agent profiles
-- carry no personal data, so any signed-in user may read them; the app labels
-- them "AI agent" and Telegram messages put 🤖 before the name.
--
-- is_agent is set here and by the service role only: a person could otherwise
-- mark their own profile (profiles_update_self) and make it world-readable.

alter table public.profiles add column if not exists is_agent boolean not null default false;

update public.profiles
   set is_agent = true
 where lower(email) in ('mcp-agent@nojira.internal', 'ai-agent@nojira.internal');

drop policy if exists profiles_select_agents on public.profiles;
create policy profiles_select_agents on public.profiles
  for select to authenticated
  using (is_agent);

create or replace function public.profiles_guard_is_agent()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.is_agent is distinct from old.is_agent and auth.uid() is not null then
    raise exception 'is_agent is set by the server only' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_guard_is_agent on public.profiles;
create trigger profiles_guard_is_agent
  before update of is_agent on public.profiles
  for each row execute function public.profiles_guard_is_agent();
