-- Save a whole process map in one transaction: if any part fails, nothing changes.
-- Runs with the caller's own permissions (security invoker), so the usual row rules apply.
-- p_nodes: [{id, kind, label, details, role, system, optional, sort_order, changed}] — every shape to keep.
--   New ids are added; existing ones are updated only when "changed" isn't false, so a shape someone
--   else edited meanwhile isn't overwritten. The process's other shapes are removed.
-- p_edges: [{from_node, to_node, label, exception, sort_order}] — the process's arrows; only the ones
--   that differ are removed or added, so History shows what actually changed.
create or replace function public.ss_save_process_map(p_process uuid, p_nodes jsonb, p_edges jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  v_company uuid;
begin
  select company_id into v_company from public.ss_processes where id = p_process;
  if v_company is null then raise exception 'That process was not found.'; end if;
  if not public.ss_can_edit(v_company) then raise exception 'You don''t have permission to edit this process.'; end if;
  -- Shape ids sent in must be new, or belong to this process.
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
end $$;

revoke execute on function public.ss_save_process_map(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.ss_save_process_map(uuid, jsonb, jsonb) to authenticated;
