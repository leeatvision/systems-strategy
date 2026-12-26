-- Process map display options, saved per process (screen, print and export all follow them):
-- map_lanes draws a swimlane per role; map_wrap wraps a long map into rows.
alter table public.ss_processes
  add column if not exists map_lanes boolean not null default false,
  add column if not exists map_wrap boolean not null default false;
