-- Personal MCP tokens.
--
-- An employee connects their own AI client (Claude Code, Codex, Cursor,
-- Claude.ai / ChatGPT connectors, ...) to Qira through the mcp-member edge
-- function. Unlike the operator's mcp-server (one shared MCP_API_KEY, every
-- project, every write tool), a personal token:
--   * acts as that one person, and only in the projects they are a member of
--     right now (checked on every call, so leaving a project ends access);
--   * can read tasks, comments, attachments and the project map, and can add
--     comments — nothing else. Tasks themselves are never changed.
--
-- Only a SHA-256 of the token is stored; the token is shown once, at creation.
-- Nothing here touches existing tables or functions.

create table if not exists public.member_mcp_tokens (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  label text not null check (char_length(label) between 1 and 80),
  token_hash text not null unique,
  -- last 4 characters, so the owner can tell their tokens apart
  token_hint text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '180 days',
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index if not exists member_mcp_tokens_profile_idx on public.member_mcp_tokens (profile_id);

alter table public.member_mcp_tokens enable row level security;

drop policy if exists member_mcp_tokens_own_read on public.member_mcp_tokens;
create policy member_mcp_tokens_own_read on public.member_mcp_tokens
  for select to authenticated
  using (profile_id = auth.uid());

-- Owners read their own rows, minus the hash. Writes only through the
-- functions below; the edge function uses service_role.
revoke all on public.member_mcp_tokens from anon, authenticated;
grant select (id, profile_id, label, token_hint, created_at, expires_at, last_used_at, revoked_at)
  on public.member_mcp_tokens to authenticated;
grant select, insert, update, delete on public.member_mcp_tokens to service_role;

create or replace function public.create_member_mcp_token(p_label text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_label text := left(nullif(btrim(coalesce(p_label, '')), ''), 80);
  v_token text;
  v_row public.member_mcp_tokens;
begin
  if v_uid is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  if (select count(*) from public.member_mcp_tokens
       where profile_id = v_uid and revoked_at is null and expires_at > now()) >= 10 then
    raise exception 'You already have 10 active MCP tokens — revoke one first.' using errcode = 'P0001';
  end if;

  -- 2 x 122 random bits from the server's CSPRNG.
  v_token := 'qira_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');

  insert into public.member_mcp_tokens (profile_id, label, token_hash, token_hint)
  values (v_uid, coalesce(v_label, 'MCP'), encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), right(v_token, 4))
  returning * into v_row;

  return jsonb_build_object(
    'id', v_row.id,
    'token', v_token,
    'label', v_row.label,
    'token_hint', v_row.token_hint,
    'created_at', v_row.created_at,
    'expires_at', v_row.expires_at
  );
end;
$$;

revoke all on function public.create_member_mcp_token(text) from public, anon;
grant execute on function public.create_member_mcp_token(text) to authenticated;

create or replace function public.revoke_member_mcp_token(p_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if auth.uid() is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  update public.member_mcp_tokens
     set revoked_at = now()
   where id = p_id and profile_id = auth.uid() and revoked_at is null;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke all on function public.revoke_member_mcp_token(uuid) from public, anon;
grant execute on function public.revoke_member_mcp_token(uuid) to authenticated;
