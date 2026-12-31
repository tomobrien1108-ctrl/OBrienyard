-- O'Brien yard board database. Run this once in Supabase > SQL Editor.
-- The app talks to the database only from the server (service role key), so
-- row level security is switched on with no policies: the public anon key can read nothing.

create table if not exists staff (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  pin_hash text not null,
  can_move boolean not null default true,
  active boolean not null default true,
  failed_attempts int not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default now()
);

alter table staff add column if not exists is_admin boolean not null default false;
-- Email + password sign in for computers. Tablets registered by a manager keep the name + PIN sign in.
alter table staff add column if not exists email text;
alter table staff add column if not exists password_hash text;
create unique index if not exists staff_email_idx on staff (lower(email)) where email is not null and active;
-- Packer ID: the code forklift operators type on the yard tablets (matches dotwms). Empty = initials rule.
alter table staff add column if not exists packer_id text;
-- Dock bookings app access: 'view', 'booker', 'forklift' (Forklift view) or 'supervisor'. Managers (is_admin) are Super users. Empty = supervisor.
alter table staff add column if not exists dock_role text;
-- Which other apps they can open. People added from the dock app's Users page (dock_role set) start with neither;
-- people added from the yard board keep both. Managers always have both. Empty = allowed.
alter table staff add column if not exists yard_access boolean;
alter table staff add column if not exists portal_access boolean;
-- Super users' sign-in codes (authenticator app). pending: set up but not yet confirmed with a first code.
alter table staff add column if not exists totp_secret text;
alter table staff add column if not exists totp_pending text;
alter table staff add column if not exists totp_fails int not null default 0;
update staff set yard_access = (dock_role is null or is_admin) where yard_access is null;
update staff set portal_access = (dock_role is null or is_admin) where portal_access is null;
alter table staff alter column yard_access set default true;
alter table staff alter column portal_access set default true;

create table if not exists containers (
  id text primary key,                 -- container number, e.g. OOCU6323280
  board text not null,
  zone text not null,
  slot text not null,
  customer text,
  line text,
  tag text check (tag in ('this', 'next', 'last', 'dehire')),
  eta date,
  reused_at date,
  notes text,
  active boolean not null default true, -- false once gated out
  updated_at timestamptz not null default now(),
  updated_by text
);
create index if not exists containers_active_idx on containers (active);
alter table containers add column if not exists load text check (load in ('full', 'empty')); -- not set: Empty column = empty, else full
alter table containers add column if not exists size text check (size in ('20', '40')); -- feet
alter table containers add column if not exists import_weight numeric(5, 2); -- tonnes
alter table containers add column if not exists export_weight numeric(5, 2); -- tonnes

create table if not exists movements (
  id bigint generated always as identity primary key,
  op_id uuid not null unique,          -- from the device, so a retried offline move is only saved once
  container_id text not null,
  board text not null,
  action text not null check (action in ('gate-in', 'move', 'gate-out', 'update')),
  from_place text,                     -- "zone/slot"
  to_place text,
  detail text,
  staff_name text not null,
  at timestamptz not null,             -- when it happened on the device
  received_at timestamptz not null default now()
);
create index if not exists movements_at_idx on movements (at desc);
create index if not exists movements_container_idx on movements (container_id, at desc);

alter table staff enable row level security;
alter table containers enable row level security;
alter table movements enable row level security;

-- Applies one change from a device, all or nothing. Returns {"ok":true} or {"ok":false,"error":"..."}.
-- p_capacity: max containers in the target slot (null = no limit). Checked by the app against lib/config.ts.
create or replace function apply_op(p_op jsonb, p_staff text, p_capacity int default null)
returns jsonb
language plpgsql
as $$
declare
  v_type text := p_op->>'type';
  v_id text := upper(regexp_replace(p_op->>'container', '\s', '', 'g'));
  v_op uuid := (p_op->>'opId')::uuid;
  v_at timestamptz := coalesce((p_op->>'at')::timestamptz, now());
  c containers%rowtype;
  v_from text;
  v_to text;
  v_count int;
  v_exists boolean;
  v_detail text;
  f jsonb;
begin
  -- Already applied (the device retried)? Then it's a success.
  if exists (select 1 from movements where op_id = v_op) then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;

  -- Stop two moves to the same container from racing.
  perform pg_advisory_xact_lock(hashtext(v_id));
  select * into c from containers where id = v_id for update;
  v_exists := found;

  if v_type in ('gate-in', 'move') then
    v_to := (p_op->>'zone') || '/' || (p_op->>'slot');
    if p_capacity is not null then
      select count(*) into v_count from containers
        where active and zone = p_op->>'zone' and slot = p_op->>'slot' and id <> v_id; -- physical spot: counts both boards
      if v_count >= p_capacity then
        return jsonb_build_object('ok', false, 'error', 'slot-full');
      end if;
    end if;
  end if;

  if v_type = 'gate-in' then
    if v_exists and c.active then
      return jsonb_build_object('ok', false, 'error', 'already-in-yard');
    end if;
    insert into containers (id, board, zone, slot, customer, line, tag, eta, reused_at, notes, size, import_weight, load, active, updated_at, updated_by)
    values (v_id, p_op->>'board', p_op->>'zone', p_op->>'slot', nullif(p_op->>'customer', ''), nullif(p_op->>'line', ''),
            nullif(p_op->>'tag', ''), nullif(p_op->>'eta', '')::date,
            case when p_op->>'zone' = 'export' then v_at::date end, null, nullif(p_op->>'size', ''), nullif(p_op->>'import_weight', '')::numeric, nullif(p_op->>'load', ''), true, now(), p_staff)
    on conflict (id) do update set board = excluded.board, zone = excluded.zone, slot = excluded.slot,
      customer = excluded.customer, line = excluded.line, tag = excluded.tag, eta = excluded.eta,
      size = coalesce(excluded.size, containers.size), import_weight = excluded.import_weight, export_weight = null, load = excluded.load,
      reused_at = excluded.reused_at, notes = null, active = true, updated_at = now(), updated_by = p_staff;
    insert into movements (op_id, container_id, board, action, from_place, to_place, staff_name, at)
    values (v_op, v_id, p_op->>'board', 'gate-in', null, v_to, p_staff, v_at);

  elsif v_type = 'move' then
    if not v_exists or not c.active then
      return jsonb_build_object('ok', false, 'error', 'not-found');
    end if;
    v_from := c.zone || '/' || c.slot;
    if v_from = v_to and c.board = p_op->>'board' then
      return jsonb_build_object('ok', true, 'noop', true);
    end if;
    update containers set board = p_op->>'board', zone = p_op->>'zone', slot = p_op->>'slot',
      reused_at = case when p_op->>'zone' = 'export' and reused_at is null then v_at::date else reused_at end,
      updated_at = now(), updated_by = p_staff
    where id = v_id;
    insert into movements (op_id, container_id, board, action, from_place, to_place, staff_name, at)
    values (v_op, v_id, p_op->>'board', 'move', v_from, v_to, p_staff, v_at);

  elsif v_type = 'gate-out' then
    if not v_exists or not c.active then
      return jsonb_build_object('ok', false, 'error', 'not-found');
    end if;
    update containers set active = false, export_weight = coalesce(nullif(p_op->>'export_weight', '')::numeric, export_weight),
      updated_at = now(), updated_by = p_staff where id = v_id;
    insert into movements (op_id, container_id, board, action, from_place, to_place, detail, staff_name, at)
    values (v_op, v_id, c.board, 'gate-out', c.zone || '/' || c.slot, null,
            nullif(concat_ws(' · ',
              case p_op->>'out' when 'dehire' then 'Dehire' when 'export' then 'Export' end,
              case when coalesce(p_op->>'export_weight', '') <> '' then 'Weight: ' || (p_op->>'export_weight') || 'T' end,
              case when coalesce(btrim(p_op->>'truck'), '') <> '' then 'Driver: ' || left(btrim(p_op->>'truck'), 40) end,
              case when coalesce(btrim(p_op->>'dest'), '') <> '' then 'To: ' || left(btrim(p_op->>'dest'), 40) end), ''), p_staff, v_at);

  elsif v_type = 'update' then
    if not v_exists or not c.active then
      return jsonb_build_object('ok', false, 'error', 'not-found');
    end if;
    f := coalesce(p_op->'fields', '{}'::jsonb);
    update containers set
      customer = case when f ? 'customer' then nullif(f->>'customer', '') else customer end,
      line = case when f ? 'line' then nullif(f->>'line', '') else line end,
      tag = case when f ? 'tag' then nullif(f->>'tag', '') else tag end,
      eta = case when f ? 'eta' then nullif(f->>'eta', '')::date else eta end,
      reused_at = case when f ? 'reused_at' then nullif(f->>'reused_at', '')::date else reused_at end,
      notes = case when f ? 'notes' then nullif(f->>'notes', '') else notes end,
      size = case when f ? 'size' then nullif(f->>'size', '') else size end,
      load = case when f ? 'load' then nullif(f->>'load', '') else load end,
      import_weight = case when f ? 'import_weight' then nullif(f->>'import_weight', '')::numeric else import_weight end,
      export_weight = case when f ? 'export_weight' then nullif(f->>'export_weight', '')::numeric else export_weight end,
      updated_at = now(), updated_by = p_staff
    where id = v_id;
    select string_agg(key || ': ' || coalesce(nullif(value #>> '{}', ''), '(none)'), ', ') into v_detail from jsonb_each(f);
    insert into movements (op_id, container_id, board, action, from_place, to_place, detail, staff_name, at)
    values (v_op, v_id, c.board, 'update', null, null, v_detail, p_staff, v_at);

  else
    return jsonb_build_object('ok', false, 'error', 'bad-op');
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

-- Small key/value settings, e.g. the OneDrive link to the containers sheet and when it was last read.
create table if not exists settings (
  key text primary key,
  value jsonb,
  updated_at timestamptz not null default now()
);
alter table settings enable row level security;

-- Dock bookings app: bookings ('appts'), bays ('docks') and its lists ('settings'/'docklists'), stored as JSON documents.
create table if not exists dock_docs (
  col text not null,
  id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (col, id)
);
create index if not exists dock_docs_updated_idx on dock_docs (updated_at);
alter table dock_docs enable row level security;

-- One-off (safe to re-run): Visy 20' containers belong on the Interstate board.
with moved as (
  update containers set board = 'interstate', zone = 'visy', slot = 'visy-20', updated_at = now(), updated_by = 'Board update'
  where board = 'import-export' and zone = 'export' and slot = 'visy-20'
  returning id
)
insert into movements (op_id, container_id, board, action, from_place, to_place, detail, staff_name, at)
select gen_random_uuid(), id, 'interstate', 'move', 'export/visy-20', 'visy/visy-20', 'Visy 20'' is interstate', 'Board update', now() from moved;

-- (A one-off that moved Bay 1 Unloaded containers to Interstate ran on 15 Dec 2026. Removed so Bay 1 can be used again.)

-- One-off (safe to re-run): Bay 1 is on both boards. Only QUBU (GEO interstate) containers belong in Interstate Bay 1.
with moved as (
  update containers set board = 'import-export', zone = 'import', slot = 'bay-1', updated_at = now(), updated_by = 'Board update'
  where board = 'interstate' and zone = 'unloaded' and id not like 'QUBU%'
  returning id
)
insert into movements (op_id, container_id, board, action, from_place, to_place, detail, staff_name, at)
select gen_random_uuid(), id, 'import-export', 'move', 'unloaded/bay-1', 'import/bay-1', 'Only QUBU go in Interstate Bay 1', 'Board update', now() from moved;

-- One-off (safe to re-run): QUBU (GEO interstate) containers in Import Bay 1 belong in Interstate/Rail Bay 1.
with moved as (
  update containers set board = 'interstate', zone = 'import', slot = 'bay-1', updated_at = now(), updated_by = 'Board update'
  where active and board = 'import-export' and zone = 'import' and slot = 'bay-1' and id like 'QUBU%'
  returning id
)
insert into movements (op_id, container_id, board, action, from_place, to_place, detail, staff_name, at)
select gen_random_uuid(), id, 'interstate', 'move', 'import/bay-1', 'import/bay-1', 'QUBU go in Interstate/Rail Bay 1', 'Board update', now() from moved;

-- One-off (safe to re-run): Last week (blue) and Dehire (red) are no longer loading colours.
update containers set tag = null, updated_at = now(), updated_by = 'Board update' where tag in ('last', 'dehire');

-- One-off (safe to re-run): Interstate/Rail now has the core yard columns. Its Bay 1 (was "Unloaded") becomes
-- Import > Bay 1, and anything in the old placeholder columns goes to "To place".
with moved as (
  update containers set zone = 'import', slot = 'bay-1', updated_at = now(), updated_by = 'Board update'
  where active and board = 'interstate' and zone = 'unloaded'
  returning id
)
insert into movements (op_id, container_id, board, action, from_place, to_place, detail, staff_name, at)
select gen_random_uuid(), id, 'interstate', 'move', 'unloaded/bay-1', 'import/bay-1', 'Interstate/Rail has the yard columns', 'Board update', now() from moved;
with moved as (
  update containers set zone = 'tray', slot = 'tray', updated_at = now(), updated_by = 'Board update'
  where active and board = 'interstate' and zone in ('inbound', 'yard', 'outbound', 'departed')
  returning id, zone, slot
)
insert into movements (op_id, container_id, board, action, from_place, to_place, detail, staff_name, at)
select gen_random_uuid(), id, 'interstate', 'move', null, 'tray/tray', 'Old Interstate column removed', 'Board update', now() from moved;

-- Archive: dock bookings dated more than 90 days ago move here once a day (lib/dock.ts, autoArchive),
-- so the dock app and the driver check-in pages only ever load recent bookings. Searchable from the dock app.
create table if not exists dock_archive (
  id text primary key,
  date text,
  data jsonb not null,
  updated_at timestamptz,
  archived_at timestamptz not null default now()
);
create index if not exists dock_archive_date_idx on dock_archive (date);
alter table dock_archive enable row level security;
-- The driver check-in pages read only bookings in a date window.
create index if not exists dock_docs_appt_date_idx on dock_docs ((data->>'date')) where col = 'appts';

-- File exports (Settings > File exports in the dock app): the emails waiting to go out, and the log of what was sent.
-- The unique key means an export emails each thing about a booking once, however many times the booking is saved. For a daily file,
-- appt_id is 'daily' and dedupe is the day and time it was due.
create table if not exists dock_notify (
  id uuid primary key,
  rule_id text not null,
  appt_id text not null,
  event text not null,
  dedupe text not null,
  no integer,
  status text not null default 'pending',
  sent_to text,
  error text,
  tries integer not null default 0,
  next_at timestamptz not null,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (rule_id, appt_id, dedupe)
);
create index if not exists dock_notify_due_idx on dock_notify (next_at) where status in ('pending', 'sending');
create index if not exists dock_notify_created_idx on dock_notify (created_at desc);
alter table dock_notify enable row level security;

-- Live chat between the forklift tablets and the supervisors. One conversation per forklift operator (op_id = staff.id).
-- id comes from the device, so a message resent after a signal drop is only saved once.
create table if not exists dock_chat (
  id uuid primary key,
  seq bigint generated always as identity unique,
  op_id text not null,
  op_name text not null,
  from_op boolean not null,            -- true: the operator wrote it. false: a supervisor did
  by_id text not null,
  by_name text not null,
  text text not null,
  about text,                          -- the bay and booking open on the tablet, e.g. "Dock 2 · #325"
  written_at timestamptz not null,     -- when it was typed (it may have waited for signal)
  at timestamptz not null default now()
);
create index if not exists dock_chat_op_idx on dock_chat (op_id, seq);
create index if not exists dock_chat_at_idx on dock_chat (at);
alter table dock_chat enable row level security;
-- How far each side has read. Supervisors share one marker per operator.
create table if not exists dock_chat_read (
  op_id text not null,
  side text not null check (side in ('op', 'sup')),
  seq bigint not null,
  by_name text,
  at timestamptz not null default now(),
  primary key (op_id, side)
);
alter table dock_chat_read enable row level security;
-- Security log: sign-ins (good and bad), refused actions, deletes and staff changes, with where they came from.
-- level: 'info' (normal), 'watch' (worth a look) or 'alert' (looks wrong). flag says why, in plain words.
-- Super users see it at /security and mark alerts as checked. Rows older than 90 days are cleared out.
create table if not exists security_events (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  kind text not null,
  level text not null default 'info' check (level in ('info', 'watch', 'alert')),
  flag text,
  staff_id text,
  staff_name text,
  detail text,
  ip text,
  country text,
  agent text,
  tablet boolean,
  reviewed_at timestamptz,
  reviewed_by text
);
create index if not exists security_events_at_idx on security_events (at desc);
create index if not exists security_events_ip_idx on security_events (ip, kind, at desc);
create index if not exists security_events_who_idx on security_events (staff_name, kind, at desc);
create index if not exists security_events_open_idx on security_events (at desc) where level <> 'info' and reviewed_at is null;
alter table security_events enable row level security;

-- Change log: every change made in the dock app (lib/dock-log.ts). Super users see all of it, Supervisors only the bookings. Kept for good.
-- key stops the same change being listed twice. search is everything in the entry as text.
create table if not exists dock_log (
  key text primary key,
  at timestamptz not null default now(),
  kind text not null,                  -- booking, operator, list or admin
  doc text not null default '',
  no text not null default '',         -- booking number
  title text not null default '',
  who text not null default '',
  what text not null default '',
  changes jsonb not null default '[]', -- [{ label, was, now }]
  search text not null default ''
);
create index if not exists dock_log_at_idx on dock_log (at desc, key desc);
create index if not exists dock_log_who_idx on dock_log (who, at desc);
alter table dock_log enable row level security;
