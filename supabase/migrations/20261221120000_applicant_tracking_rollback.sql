-- =====================================================================
-- ROLLBACK for 20261221120000_applicant_tracking.sql
--
-- WARNING: permanently deletes ALL applicant tracking data (applicants,
-- step items, payments, notes, activity, tracks, payment types).
-- Existing tables (jobs, applications, deployment_updates, staff_profiles
-- rows, audit_log) are not touched, except that staff_profiles.role is removed.
--
-- Before running: empty the 'applicant-docs' bucket in the Supabase dashboard
-- (Storage > applicant-docs > select all > Delete). Supabase does not allow
-- deleting storage files with SQL, and a bucket that still has files cannot
-- be dropped (this script then stops and changes nothing).
-- =====================================================================

begin;

-- Storage
drop policy if exists "Staff can read applicant docs"    on storage.objects;
drop policy if exists "Staff can upload applicant docs"  on storage.objects;
drop policy if exists "Staff can replace applicant docs" on storage.objects;
drop policy if exists "Owner can delete applicant docs"  on storage.objects;
delete from storage.buckets where id = 'applicant-docs';

-- Tables (dropping a table also removes its policies, triggers, indexes
-- and its entry in the supabase_realtime publication). Children first.
drop table if exists public.applicant_activity;
drop table if exists public.applicant_notes;
drop table if exists public.applicant_payments;
drop table if exists public.applicant_step_items;
drop table if exists public.applicants;
drop table if exists public.payment_types;
drop table if exists public.processing_tracks;

-- Trigger functions and helpers
drop function if exists public.guard_activity();
drop function if exists public.guard_note();
drop function if exists public.guard_payment();
drop function if exists public.sync_deployed_status();
drop function if exists public.guard_applicant_status();
drop function if exists public.set_row_audit_fields();
drop function if exists public.valid_track_steps(jsonb);

-- Staff roles
drop trigger if exists staff_profiles_guard_role on public.staff_profiles;
drop function if exists public.guard_staff_role();
alter table public.staff_profiles drop constraint if exists staff_profiles_role_check;
alter table public.staff_profiles drop column if exists role;
drop function if exists public.is_owner();
drop function if exists public.is_staff();

commit;
