-- Warn instead of overwriting: a save says which version of the map it was made from, and is refused
-- if someone else changed the map since.
--
-- ss_process_map_token: a fingerprint of a process map's shapes and arrows (every field a person edits).
-- Runs with the caller's own permissions, so only members can read it.
create or replace function public.ss_process_map_token(p_process uuid)
returns text language sql stable security invoker set search_path = '' as $$
  select md5(
    coalesce((select string_agg(concat_ws(chr(31), n.id, n.kind, n.label, n.details, n.role, n.system, n.optional, n.sort_order), chr(30) order by n.id)
              from public.ss_process_nodes n where n.process_id = p_process), '')
    || chr(29) ||
    coalesce((select string_agg(concat_ws(chr(31), e.from_node, e.to_node, e.label, e.exception, e.sort_order), chr(30)
                                order by e.from_node, e.to_node, e.sort_order, e.label, e.exception)
              from public.ss_process_edges e where e.process_id = p_process), ''))
$$;
revoke execute on function public.ss_process_map_token(uuid) from public, anon;
grant execute on function public.ss_process_map_token(uuid) to authenticated;

-- The save takes the fingerprint it was made from (p_token). If the map has changed since, nothing is
-- saved and it fails with code P0409. Saves to one process take turns, so two at once can't both pass.
drop function if exists public.ss_save_process_map(uuid, jsonb, jsonb);
create or replace function public.ss_save_process_map(p_process uuid, p_nodes jsonb, p_edges jsonb, p_token text default null)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  v_company uuid;
begin
  select company_id into v_company from public.ss_processes where id = p_process;
  if v_company is null then raise exception 'That process was not found.'; end if;
  if not public.ss_can_edit(v_company) then raise exception 'You don''t have permission to edit this process.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('ss_process_map:' || p_process::text, 0));
  if p_token is not null and p_token is distinct from public.ss_process_map_token(p_process) then
    raise exception 'Someone else changed this process since you opened it.' using errcode = 'P0409';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_nodes) j join public.ss_process_nodes n on n.id = (j->>'id')::uuid
    where n.process_id <> p_process
  ) then raise exception 'A shape belongs to another process.'; end if;

  delete from public.ss_process_edges e where e.process_id = p_process and not exists (
    select 1 from jsonb_array_elements(p_edges) j
    where (j->>'from_node')::uuid = e.from_node and (j->>'to_node')::uuid = e.to_node
      and coalesce(j->>'label', '') = coalesce(e.label, '') and coalesce((j->>'exception')::boolean, false) = e.exception
      and coalesce((j->>'sort_order')::int, 0) = e.sort_order);
  delete from public.ss_process_nodes where process_id = p_process
    and id not in (select (j->>'id')::uuid from jsonb_array_elements(p_nodes) j);

  insert into public.ss_process_nodes (id, company_id, process_id, kind, label, details, role, system, optional, sort_order)
  select (j->>'id')::uuid, v_company, p_process, j->>'kind', coalesce(j->>'label', ''), nullif(j->>'details', ''), nullif(j->>'role', ''),
         nullif(j->>'system', ''), coalesce((j->>'optional')::boolean, false), coalesce((j->>'sort_order')::int, 0)
  from jsonb_array_elements(p_nodes) j
  where coalesce((j->>'changed')::boolean, true)
  on conflict (id) do update set
    kind = excluded.kind, label = excluded.label, details = excluded.details, role = excluded.role, system = excluded.system,
    optional = excluded.optional, sort_order = excluded.sort_order
  where (public.ss_process_nodes.kind, public.ss_process_nodes.label, public.ss_process_nodes.details, public.ss_process_nodes.role, public.ss_process_nodes.system,
         public.ss_process_nodes.optional, public.ss_process_nodes.sort_order)
    is distinct from (excluded.kind, excluded.label, excluded.details, excluded.role, excluded.system, excluded.optional, excluded.sort_order);

  insert into public.ss_process_edges (company_id, process_id, from_node, to_node, label, exception, sort_order)
  select v_company, p_process, (j->>'from_node')::uuid, (j->>'to_node')::uuid, nullif(j->>'label', ''),
         coalesce((j->>'exception')::boolean, false), coalesce((j->>'sort_order')::int, 0)
  from jsonb_array_elements(p_edges) j
  where not exists (
    select 1 from public.ss_process_edges e
    where e.process_id = p_process and e.from_node = (j->>'from_node')::uuid and e.to_node = (j->>'to_node')::uuid
      and coalesce(e.label, '') = coalesce(j->>'label', '') and e.exception = coalesce((j->>'exception')::boolean, false)
      and e.sort_order = coalesce((j->>'sort_order')::int, 0));
  -- The new fingerprint, so the next save from this screen is checked against what it just saved.
  return public.ss_process_map_token(p_process);
end $$;
revoke execute on function public.ss_save_process_map(uuid, jsonb, jsonb, text) from public, anon;
grant execute on function public.ss_save_process_map(uuid, jsonb, jsonb, text) to authenticated;
