-- =====================================================================
-- Applicant tracking module for the staff dashboard (admin.html)
-- Migration: 20261221120000_applicant_tracking
-- Rollback:  20261221120000_applicant_tracking_rollback.sql
--
-- Run the whole file once in the Supabase SQL Editor. It runs in one
-- transaction: if any statement fails, nothing is changed.
--
-- Security model
--   anon (the public website):  no access to anything created here.
--   staff (has a staff_profiles row): read/write applicant processing data.
--   owner (staff_profiles.role = 'owner'): staff rights plus settings,
--     voiding payments and withdrawing applicants.
--   Payments and activity are never deleted through the API.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 0. Precheck: the existing keys this migration links to must be uuid.
-- ---------------------------------------------------------------------
do $$
declare
  t text;
begin
  select data_type into t from information_schema.columns
   where table_schema = 'public' and table_name = 'applications' and column_name = 'id';
  if t is distinct from 'uuid' then
    raise exception 'Expected public.applications.id to be uuid, found %', coalesce(t, 'nothing');
  end if;

  select data_type into t from information_schema.columns
   where table_schema = 'public' and table_name = 'jobs' and column_name = 'id';
  if t is distinct from 'uuid' then
    raise exception 'Expected public.jobs.id to be uuid, found %', coalesce(t, 'nothing');
  end if;

  select data_type into t from information_schema.columns
   where table_schema = 'public' and table_name = 'staff_profiles' and column_name = 'user_id';
  if t is distinct from 'uuid' then
    raise exception 'Expected public.staff_profiles.user_id to be uuid, found %', coalesce(t, 'nothing');
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 1. Staff roles
-- ---------------------------------------------------------------------
alter table public.staff_profiles
  add column role text not null default 'staff';
alter table public.staff_profiles
  add constraint staff_profiles_role_check check (role in ('staff', 'owner'));

-- Make the owner (run separately, after this migration, with the real email):
-- update public.staff_profiles set role = 'owner'
--  where user_id = (select id from auth.users where email = '<OWNER_EMAIL>');

-- Helper: is the current user a staff member?
create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.staff_profiles where user_id = (select auth.uid())
  );
$$;

-- Helper: is the current user the owner?
create or replace function public.is_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.staff_profiles
     where user_id = (select auth.uid()) and role = 'owner'
  );
$$;

revoke all on function public.is_staff() from public, anon;
revoke all on function public.is_owner() from public, anon;
grant execute on function public.is_staff() to authenticated;
grant execute on function public.is_owner() to authenticated;

-- The dashboard lets each user save their own display name (upsert into
-- staff_profiles). Without this guard a user could also write role='owner'.
-- Through the API: a new row is always 'staff' unless the owner creates it,
-- and only the owner may change a role. The SQL Editor (no auth.uid()) is
-- not restricted, so the owner can be set there.
create or replace function public.guard_staff_role()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.role is distinct from 'staff' and not public.is_owner() then
      new.role := 'staff';
    end if;
  elsif new.role is distinct from old.role and not public.is_owner() then
    raise exception 'Only the owner can change staff roles';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_staff_role() from public, anon, authenticated;

create trigger staff_profiles_guard_role
  before insert or update on public.staff_profiles
  for each row execute function public.guard_staff_role();

-- ---------------------------------------------------------------------
-- 2. Shared trigger functions
-- ---------------------------------------------------------------------

-- Fills created_by / updated_by / timestamps from the logged-in user, so the
-- browser cannot fake who made a change. created_* never change after insert.
create or replace function public.set_row_audit_fields()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
    new.updated_at := now();
    new.created_by := coalesce((select auth.uid()), new.created_by);
    new.updated_by := coalesce((select auth.uid()), new.updated_by);
  else
    new.created_at := old.created_at;
    new.created_by := old.created_by;
    new.updated_at := now();
    new.updated_by := coalesce((select auth.uid()), new.updated_by);
  end if;
  return new;
end;
$$;
revoke all on function public.set_row_audit_fields() from public, anon, authenticated;

-- Validates the shape of processing_tracks.steps:
-- [{key, label, items:[{key, label}, ...]}, ...], keys unique within a track.
create or replace function public.valid_track_steps(steps jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  step jsonb;
  item jsonb;
  step_keys text[] := '{}';
  item_keys text[] := '{}';
begin
  if steps is null or jsonb_typeof(steps) <> 'array' or jsonb_array_length(steps) = 0 then
    return false;
  end if;
  for step in select value from jsonb_array_elements(steps) loop
    if jsonb_typeof(step) <> 'object'
       or coalesce(btrim(step->>'key'), '') = ''
       or coalesce(btrim(step->>'label'), '') = ''
       or jsonb_typeof(step->'items') is distinct from 'array'
       or jsonb_array_length(step->'items') = 0
       or (step->>'key') = any(step_keys) then
      return false;
    end if;
    step_keys := step_keys || (step->>'key');
    for item in select value from jsonb_array_elements(step->'items') loop
      if jsonb_typeof(item) <> 'object'
         or coalesce(btrim(item->>'key'), '') = ''
         or coalesce(btrim(item->>'label'), '') = ''
         or (item->>'key') = any(item_keys) then
        return false;
      end if;
      item_keys := item_keys || (item->>'key');
    end loop;
  end loop;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- 3. Tables
-- ---------------------------------------------------------------------

-- Processing tracks: the ordered steps an applicant goes through.
-- Stored as data so the owner can change steps without code changes.
create table public.processing_tracks (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique,
  name        text not null check (btrim(name) <> ''),
  -- {"categories": ["domestic_helper"], "destinations": ["Hong Kong", ...]}
  applies_to  jsonb not null default '{}'::jsonb check (jsonb_typeof(applies_to) = 'object'),
  steps       jsonb not null check (public.valid_track_steps(steps)),
  sort_order  integer not null default 0,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  created_by  uuid default auth.uid() references auth.users(id) on delete set null,
  updated_by  uuid default auth.uid() references auth.users(id) on delete set null
);

-- Applicants being processed (one profile per person).
create table public.applicants (
  id                 uuid primary key default gen_random_uuid(),
  application_id     uuid references public.applications(id) on delete set null,
  full_name          text not null check (btrim(full_name) <> ''),
  contact            text,
  email              text,
  job_id             uuid references public.jobs(id) on delete set null,
  position           text,
  employer           text,
  destination        text,
  category           text check (category in ('domestic_helper', 'skilled_worker')),
  track_id           uuid references public.processing_tracks(id),
  -- true when no track matched category + destination and the default was used
  track_needs_review boolean not null default false,
  assigned_staff     uuid references auth.users(id) on delete set null,
  passport_expiry    date,
  flight_date        date,
  status             text not null default 'active' check (status in ('active', 'deployed', 'withdrawn')),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  created_by         uuid default auth.uid() references auth.users(id) on delete set null,
  updated_by         uuid default auth.uid() references auth.users(id) on delete set null
);
-- A website application can be turned into at most one profile.
create unique index applicants_application_id_key on public.applicants (application_id) where application_id is not null;
create index applicants_status_idx         on public.applicants (status);
create index applicants_destination_idx    on public.applicants (destination);
create index applicants_track_id_idx       on public.applicants (track_id);
create index applicants_job_id_idx         on public.applicants (job_id);
create index applicants_assigned_staff_idx on public.applicants (assigned_staff);

-- Status and date of each step item for an applicant (e.g. Medical, OWWA).
create table public.applicant_step_items (
  id            uuid primary key default gen_random_uuid(),
  applicant_id  uuid not null references public.applicants(id) on delete cascade,
  step_key      text not null,
  item_key      text not null,
  status        text not null default 'not_started' check (status in ('not_started', 'pending', 'done')),
  done_on       date,
  -- item-specific fields, e.g. Medical: {"clinic", "exam_date", "result", "expiry_date"}
  details       jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  created_by    uuid default auth.uid() references auth.users(id) on delete set null,
  updated_by    uuid default auth.uid() references auth.users(id) on delete set null,
  unique (applicant_id, step_key, item_key)
);
create index applicant_step_items_item_idx on public.applicant_step_items (item_key, status);

-- Editable list of payment types (owner only).
create table public.payment_types (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique check (btrim(name) <> ''),
  sort_order  integer not null default 0,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  created_by  uuid default auth.uid() references auth.users(id) on delete set null,
  updated_by  uuid default auth.uid() references auth.users(id) on delete set null
);

-- Payments ledger. Never deleted: a wrong entry is voided with a reason.
-- on delete restrict: an applicant with payments cannot be deleted by accident.
create table public.applicant_payments (
  id            uuid primary key default gen_random_uuid(),
  applicant_id  uuid not null references public.applicants(id) on delete restrict,
  paid_on       date not null,
  payment_type  text not null check (btrim(payment_type) <> ''),
  amount        numeric(12,2) not null check (amount > 0),
  currency      text not null default 'PHP',
  or_number     text,  -- optional OR / receipt number
  notes         text,
  received_by   uuid not null default auth.uid() references auth.users(id),
  voided        boolean not null default false,
  void_reason   text,
  voided_by     uuid references auth.users(id),
  voided_at     timestamptz,
  created_at    timestamptz not null default now(),
  check (not voided or (voided_by is not null and voided_at is not null and coalesce(btrim(void_reason), '') <> ''))
);
create index applicant_payments_applicant_id_idx on public.applicant_payments (applicant_id);
create index applicant_payments_paid_on_idx      on public.applicant_payments (paid_on);

-- Notes on an applicant (missing requirements, reminders, issues).
create table public.applicant_notes (
  id            uuid primary key default gen_random_uuid(),
  applicant_id  uuid not null references public.applicants(id) on delete cascade,
  body          text not null check (btrim(body) <> ''),
  category      text not null default 'general' check (category in ('missing_requirement', 'reminder', 'issue', 'general')),
  pinned        boolean not null default false,
  author        uuid not null default auth.uid() references auth.users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index applicant_notes_applicant_id_idx on public.applicant_notes (applicant_id);
create index applicant_notes_pinned_idx       on public.applicant_notes (pinned) where pinned;

-- Append-only activity log per applicant.
-- on delete restrict: an applicant with history cannot be deleted by accident.
create table public.applicant_activity (
  id            uuid primary key default gen_random_uuid(),
  applicant_id  uuid not null references public.applicants(id) on delete restrict,
  actor         uuid not null default auth.uid() references auth.users(id),
  action        text not null check (btrim(action) <> ''),
  details       jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at    timestamptz not null default now()
);
create index applicant_activity_applicant_id_idx on public.applicant_activity (applicant_id, created_at desc);
create index applicant_activity_created_at_idx   on public.applicant_activity (created_at desc);

-- ---------------------------------------------------------------------
-- 4. Table triggers (integrity rules the browser cannot bypass)
-- ---------------------------------------------------------------------
create trigger processing_tracks_audit_fields    before insert or update on public.processing_tracks    for each row execute function public.set_row_audit_fields();
create trigger applicants_audit_fields           before insert or update on public.applicants           for each row execute function public.set_row_audit_fields();
create trigger applicant_step_items_audit_fields before insert or update on public.applicant_step_items for each row execute function public.set_row_audit_fields();
create trigger payment_types_audit_fields        before insert or update on public.payment_types        for each row execute function public.set_row_audit_fields();

-- Applicants: only the owner may set or clear 'withdrawn'.
create or replace function public.guard_applicant_status()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.status = 'withdrawn' and not public.is_owner() then
      raise exception 'Only the owner can withdraw an applicant';
    end if;
  elsif (new.status = 'withdrawn' or old.status = 'withdrawn')
        and new.status is distinct from old.status
        and not public.is_owner() then
    raise exception 'Only the owner can withdraw an applicant or undo a withdrawal';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_applicant_status() from public, anon, authenticated;
create trigger applicants_guard_status
  before insert or update on public.applicants
  for each row execute function public.guard_applicant_status();

-- Step items: keep applicants.status in step with the Flight item
-- ("Deployed" = Flight item Done). Withdrawn applicants are left alone.
-- Runs as the calling user (security invoker), so RLS still applies.
create or replace function public.sync_deployed_status()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.item_key = 'flight' then
    if new.status = 'done' then
      update public.applicants set status = 'deployed'
       where id = new.applicant_id and status = 'active';
    else
      update public.applicants set status = 'active'
       where id = new.applicant_id and status = 'deployed';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.sync_deployed_status() from public, anon, authenticated;
create trigger applicant_step_items_sync_deployed
  after insert or update of status on public.applicant_step_items
  for each row execute function public.sync_deployed_status();

-- Payments: received_by is the logged-in user; after insert, the only
-- allowed change is voiding (once, with a reason). Nothing else can change.
create or replace function public.guard_payment()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    return new;  -- SQL Editor / service role: corrections by the developer
  end if;
  if tg_op = 'INSERT' then
    new.received_by := (select auth.uid());
    new.created_at  := now();
    new.voided      := false;
    new.void_reason := null;
    new.voided_by   := null;
    new.voided_at   := null;
    return new;
  end if;
  if new.applicant_id is distinct from old.applicant_id
     or new.paid_on      is distinct from old.paid_on
     or new.payment_type is distinct from old.payment_type
     or new.amount       is distinct from old.amount
     or new.currency     is distinct from old.currency
     or new.or_number    is distinct from old.or_number
     or new.notes        is distinct from old.notes
     or new.received_by  is distinct from old.received_by
     or new.created_at   is distinct from old.created_at then
    raise exception 'Payments cannot be edited. Void it and add a new payment instead.';
  end if;
  if old.voided then
    raise exception 'This payment is already voided';
  end if;
  if not new.voided then
    raise exception 'The only allowed change to a payment is voiding it';
  end if;
  if not public.is_owner() then
    raise exception 'Only the owner can void a payment';
  end if;
  new.voided_by := (select auth.uid());
  new.voided_at := now();
  return new;
end;
$$;
revoke all on function public.guard_payment() from public, anon, authenticated;
create trigger applicant_payments_guard
  before insert or update on public.applicant_payments
  for each row execute function public.guard_payment();

-- Notes: the author is the logged-in user and never changes.
create or replace function public.guard_note()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.author     := coalesce((select auth.uid()), new.author);
    new.created_at := now();
  else
    new.author     := old.author;
    new.created_at := old.created_at;
    new.applicant_id := old.applicant_id;
  end if;
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function public.guard_note() from public, anon, authenticated;
create trigger applicant_notes_guard
  before insert or update on public.applicant_notes
  for each row execute function public.guard_note();

-- Activity: actor and time come from the server.
create or replace function public.guard_activity()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.actor      := coalesce((select auth.uid()), new.actor);
  new.created_at := now();
  return new;
end;
$$;
revoke all on function public.guard_activity() from public, anon, authenticated;
create trigger applicant_activity_guard
  before insert on public.applicant_activity
  for each row execute function public.guard_activity();

-- ---------------------------------------------------------------------
-- 5. Seed data (before RLS is switched on)
-- ---------------------------------------------------------------------
insert into public.processing_tracks (code, name, applies_to, sort_order, steps) values
(
  'A',
  'Domestic Helper — Hong Kong, Malaysia, Singapore, Dubai/UAE',
  '{"categories": ["domestic_helper"], "destinations": ["Hong Kong", "Malaysia", "Singapore", "Dubai/UAE"]}',
  1,
  '[
    {"key": "applied",       "label": "Applied",         "items": [{"key": "applied",   "label": "Applied"}]},
    {"key": "documents",     "label": "Documents",       "items": [{"key": "documents", "label": "Documents"}]},
    {"key": "medical",       "label": "Medical",         "items": [{"key": "medical",   "label": "Medical"}]},
    {"key": "pdos",          "label": "PDOS",            "items": [{"key": "pdos",      "label": "PDOS"}]},
    {"key": "contract_owwa", "label": "Contract + OWWA", "items": [{"key": "contract",  "label": "Contract"}, {"key": "owwa", "label": "OWWA"}]},
    {"key": "oec",           "label": "OEC",             "items": [{"key": "oec",       "label": "OEC"}]},
    {"key": "ticket",        "label": "Ticket",          "items": [{"key": "ticket",    "label": "Ticket"}]},
    {"key": "flight",        "label": "Flight",          "items": [{"key": "flight",    "label": "Flight"}]}
  ]'
),
(
  'B',
  'Domestic Helper — Saudi Arabia',
  '{"categories": ["domestic_helper"], "destinations": ["Saudi Arabia"]}',
  2,
  '[
    {"key": "applied",        "label": "Applied",          "items": [{"key": "applied",       "label": "Applied"}]},
    {"key": "documents",      "label": "Documents",        "items": [{"key": "documents",     "label": "Documents"}]},
    {"key": "medical",        "label": "Medical",          "items": [{"key": "medical",       "label": "Medical"}]},
    {"key": "pdos_biometric", "label": "PDOS + Biometric", "items": [{"key": "pdos",          "label": "PDOS"}, {"key": "biometric", "label": "Biometric"}]},
    {"key": "contract_owwa",  "label": "Contract + OWWA",  "items": [{"key": "contract",      "label": "Contract"}, {"key": "owwa", "label": "OWWA"}]},
    {"key": "oec",            "label": "OEC",              "items": [{"key": "oec",           "label": "OEC"}]},
    {"key": "visa_stamping",  "label": "Visa Stamping",    "items": [{"key": "visa_stamping", "label": "Visa Stamping"}]},
    {"key": "ticket",         "label": "Ticket",           "items": [{"key": "ticket",        "label": "Ticket"}]},
    {"key": "flight",         "label": "Flight",           "items": [{"key": "flight",        "label": "Flight"}]}
  ]'
),
(
  'C',
  'Skilled/Professional — Saudi Arabia',
  '{"categories": ["skilled_worker"], "destinations": ["Saudi Arabia"]}',
  3,
  '[
    {"key": "applied",        "label": "Applied",          "items": [{"key": "applied",       "label": "Applied"}]},
    {"key": "documents",      "label": "Documents",        "items": [{"key": "documents",     "label": "Documents"}]},
    {"key": "medical",        "label": "Medical",          "items": [{"key": "medical",       "label": "Medical"}]},
    {"key": "pdos_biometric", "label": "PDOS + Biometric", "items": [{"key": "pdos",          "label": "PDOS"}, {"key": "biometric", "label": "Biometric"}]},
    {"key": "visa_stamping",  "label": "Visa Stamping",    "items": [{"key": "visa_stamping", "label": "Visa Stamping"}]},
    {"key": "oec",            "label": "OEC",              "items": [{"key": "oec",           "label": "OEC"}]},
    {"key": "ticket",         "label": "Ticket",           "items": [{"key": "ticket",        "label": "Ticket"}]},
    {"key": "flight",         "label": "Flight",           "items": [{"key": "flight",        "label": "Flight"}]}
  ]'
);

insert into public.payment_types (name, sort_order) values
  ('Medical exam', 1),
  ('Documents processing', 2),
  ('Training / TESDA', 3),
  ('Visa / Biometrics', 4),
  ('Ticket', 5),
  ('Other', 6);

-- ---------------------------------------------------------------------
-- 6. Privileges: anon gets nothing; authenticated only what policies allow
-- ---------------------------------------------------------------------
revoke all on public.processing_tracks, public.applicants, public.applicant_step_items,
              public.payment_types, public.applicant_payments, public.applicant_notes,
              public.applicant_activity
  from anon, public;
revoke all on public.processing_tracks, public.applicants, public.applicant_step_items,
              public.payment_types, public.applicant_payments, public.applicant_notes,
              public.applicant_activity
  from authenticated;

grant select, insert, update         on public.processing_tracks    to authenticated;
grant select, insert, update         on public.applicants           to authenticated;
grant select, insert, update         on public.applicant_step_items to authenticated;
grant select, insert, update, delete on public.payment_types        to authenticated;
grant select, insert, update         on public.applicant_payments   to authenticated;
grant select, insert, update, delete on public.applicant_notes      to authenticated;
grant select, insert                 on public.applicant_activity   to authenticated;

-- ---------------------------------------------------------------------
-- 7. Row Level Security (enabled and forced on every new table)
-- ---------------------------------------------------------------------
alter table public.processing_tracks    enable row level security;
alter table public.applicants           enable row level security;
alter table public.applicant_step_items enable row level security;
alter table public.payment_types        enable row level security;
alter table public.applicant_payments   enable row level security;
alter table public.applicant_notes      enable row level security;
alter table public.applicant_activity   enable row level security;

alter table public.processing_tracks    force row level security;
alter table public.applicants           force row level security;
alter table public.applicant_step_items force row level security;
alter table public.payment_types        force row level security;
alter table public.applicant_payments   force row level security;
alter table public.applicant_notes      force row level security;
alter table public.applicant_activity   force row level security;

-- processing_tracks: staff read; owner adds and edits. No delete (deactivate instead).
create policy "Staff can read tracks"     on public.processing_tracks for select to authenticated using (public.is_staff());
create policy "Owner can add tracks"      on public.processing_tracks for insert to authenticated with check (public.is_owner());
create policy "Owner can edit tracks"     on public.processing_tracks for update to authenticated using (public.is_owner()) with check (public.is_owner());

-- applicants: staff read, create and edit. No delete. Withdrawal is owner-only (trigger).
create policy "Staff can read applicants"   on public.applicants for select to authenticated using (public.is_staff());
create policy "Staff can add applicants"    on public.applicants for insert to authenticated with check (public.is_staff());
create policy "Staff can edit applicants"   on public.applicants for update to authenticated using (public.is_staff()) with check (public.is_staff());

-- applicant_step_items: staff read, create and edit. No delete.
create policy "Staff can read step items"   on public.applicant_step_items for select to authenticated using (public.is_staff());
create policy "Staff can add step items"    on public.applicant_step_items for insert to authenticated with check (public.is_staff());
create policy "Staff can edit step items"   on public.applicant_step_items for update to authenticated using (public.is_staff()) with check (public.is_staff());

-- payment_types: staff read; owner manages the list.
create policy "Staff can read payment types"   on public.payment_types for select to authenticated using (public.is_staff());
create policy "Owner can add payment types"    on public.payment_types for insert to authenticated with check (public.is_owner());
create policy "Owner can edit payment types"   on public.payment_types for update to authenticated using (public.is_owner()) with check (public.is_owner());
create policy "Owner can delete payment types" on public.payment_types for delete to authenticated using (public.is_owner());

-- applicant_payments: staff read and record (never pre-voided); only the owner can update,
-- and the trigger limits that update to voiding. No delete.
create policy "Staff can read payments"   on public.applicant_payments for select to authenticated using (public.is_staff());
create policy "Staff can add payments"    on public.applicant_payments for insert to authenticated
  with check (public.is_staff() and voided = false and received_by = (select auth.uid()));
create policy "Owner can void payments"   on public.applicant_payments for update to authenticated
  using (public.is_owner()) with check (public.is_owner() and voided = true);

-- applicant_notes: staff read and add; authors edit and delete their own notes only.
create policy "Staff can read notes"        on public.applicant_notes for select to authenticated using (public.is_staff());
create policy "Staff can add notes"         on public.applicant_notes for insert to authenticated
  with check (public.is_staff() and author = (select auth.uid()));
create policy "Authors can edit own notes"  on public.applicant_notes for update to authenticated
  using (public.is_staff() and author = (select auth.uid()))
  with check (public.is_staff() and author = (select auth.uid()));
create policy "Authors can delete own notes" on public.applicant_notes for delete to authenticated
  using (public.is_staff() and author = (select auth.uid()));

-- applicant_activity: staff read and append as themselves. No update, no delete.
create policy "Staff can read activity"   on public.applicant_activity for select to authenticated using (public.is_staff());
create policy "Staff can add activity"    on public.applicant_activity for insert to authenticated
  with check (public.is_staff() and actor = (select auth.uid()));

-- ---------------------------------------------------------------------
-- 8. Storage: private bucket for applicant documents
--    Path: <applicant_id>/<timestamp>-<file name>. Access by signed URL only.
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('applicant-docs', 'applicant-docs', false, 10485760)  -- 10 MB per file
on conflict (id) do nothing;

create policy "Staff can read applicant docs" on storage.objects for select to authenticated
  using (bucket_id = 'applicant-docs' and public.is_staff());
create policy "Staff can upload applicant docs" on storage.objects for insert to authenticated
  with check (bucket_id = 'applicant-docs' and public.is_staff());
-- Needed to replace a file (upload with upsert).
create policy "Staff can replace applicant docs" on storage.objects for update to authenticated
  using (bucket_id = 'applicant-docs' and public.is_staff())
  with check (bucket_id = 'applicant-docs' and public.is_staff());
create policy "Owner can delete applicant docs" on storage.objects for delete to authenticated
  using (bucket_id = 'applicant-docs' and public.is_owner());

-- ---------------------------------------------------------------------
-- 9. Realtime (RLS still decides who receives each change)
-- ---------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['applicants', 'applicant_step_items', 'applicant_payments',
                           'applicant_notes', 'applicant_activity', 'processing_tracks', 'payment_types']
  loop
    if not exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

commit;
