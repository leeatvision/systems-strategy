-- Process maps: each process is a flowchart of shapes (nodes) joined by arrows (edges).
-- Replaces the step list for editing and display. The old step tables are left as they are.
--   kind: start, end (terminators), activity, decision, document, data
--   an edge from a decision carries its branch label; exception marks an exception path
--   an edge may point back to an earlier node (a loop) or join a later one (reconvergence)
-- New tables only; nothing existing changes.

create table public.ss_process_nodes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.ss_companies(id) on delete cascade,
  process_id uuid not null references public.ss_processes(id) on delete cascade,
  kind text not null default 'activity' check (kind in ('start', 'end', 'activity', 'decision', 'document', 'data')),
  label text not null default '',
  details text,
  role text,
  system text,
  optional boolean not null default false,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on public.ss_process_nodes (process_id, sort_order);

create table public.ss_process_edges (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.ss_companies(id) on delete cascade,
  process_id uuid not null references public.ss_processes(id) on delete cascade,
  from_node uuid not null references public.ss_process_nodes(id) on delete cascade,
  to_node uuid not null references public.ss_process_nodes(id) on delete cascade,
  label text,
  exception boolean not null default false,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (from_node <> to_node)
);
create index on public.ss_process_edges (process_id);
create index on public.ss_process_edges (from_node);

-- Both ends of an arrow belong to the arrow's process.
create or replace function public.ss_process_edge_check()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if (select count(*) from public.ss_process_nodes n where n.id in (new.from_node, new.to_node) and n.process_id = new.process_id and n.company_id = new.company_id) <> 2 then
    raise exception 'Both ends of an arrow must be in the same process.';
  end if;
  return new;
end $$;
create trigger ss_process_edge_check before insert or update on public.ss_process_edges
  for each row execute function public.ss_process_edge_check();

do $$
declare t text;
begin
  foreach t in array array['ss_process_nodes', 'ss_process_edges'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('create policy "members read" on public.%I for select to authenticated using (public.ss_is_member(company_id))', t);
    execute format('create policy "members add" on public.%I for insert to authenticated with check (public.ss_can_edit(company_id))', t);
    execute format('create policy "members edit" on public.%I for update to authenticated using (public.ss_can_edit(company_id)) with check (public.ss_can_edit(company_id))', t);
    execute format('create policy "members remove" on public.%I for delete to authenticated using (public.ss_can_edit(company_id))', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('create trigger ss_log after insert or update or delete on public.%I for each row execute function public.ss_log_change()', t);
    execute format('create trigger ss_touch before update on public.%I for each row execute function public.ss_touch_updated_at()', t);
  end loop;
end $$;
