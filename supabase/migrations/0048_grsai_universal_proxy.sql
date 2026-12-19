-- =============================================================================
-- TOK-GRSAI-UNIVERSAL-PROXY-01
-- Synced GRSAI catalog and generic generate/result jobs.
-- Does not alter recharge, API keys, or chat settlement.
--
-- Apply once in the Supabase SQL Editor as a single script.
-- Keep this begin/commit pair. Do not split the file.
-- Production DMIT uses SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY over REST.
-- Do not add DB_URL, and do not use the service role key as a database password.
-- =============================================================================

begin;

create table if not exists public.grsai_synced_models (
  model_id text primary key
);

alter table public.grsai_synced_models add column if not exists display_name text;
alter table public.grsai_synced_models add column if not exists owned_by text;
alter table public.grsai_synced_models add column if not exists model_type text;
alter table public.grsai_synced_models add column if not exists upstream_status text not null default 'available';
alter table public.grsai_synced_models add column if not exists capabilities jsonb not null default '{}'::jsonb;
alter table public.grsai_synced_models add column if not exists cost_rmb numeric(16, 6);
alter table public.grsai_synced_models add column if not exists cost_unit text;
alter table public.grsai_synced_models add column if not exists input_cost_rmb numeric(16, 6);
alter table public.grsai_synced_models add column if not exists output_cost_rmb numeric(16, 6);
alter table public.grsai_synced_models add column if not exists sale_points numeric(16, 6);
alter table public.grsai_synced_models add column if not exists sale_unit text;
alter table public.grsai_synced_models add column if not exists sellable boolean not null default false;
alter table public.grsai_synced_models add column if not exists first_seen_at timestamptz not null default now();
alter table public.grsai_synced_models add column if not exists synced_at timestamptz not null default now();

create table if not exists public.grsai_proxy_jobs (
  id uuid primary key default gen_random_uuid()
);

alter table public.grsai_proxy_jobs add column if not exists user_id uuid;
alter table public.grsai_proxy_jobs add column if not exists api_key_id uuid;
alter table public.grsai_proxy_jobs add column if not exists model_id text;
alter table public.grsai_proxy_jobs add column if not exists idempotency_key text;
alter table public.grsai_proxy_jobs add column if not exists upstream_job_id text;
alter table public.grsai_proxy_jobs add column if not exists status text not null default 'reserved';
alter table public.grsai_proxy_jobs add column if not exists sale_unit text;
alter table public.grsai_proxy_jobs add column if not exists sale_points numeric(16, 6) not null default 0;
alter table public.grsai_proxy_jobs add column if not exists reserved_points numeric(16, 6) not null default 0;
alter table public.grsai_proxy_jobs add column if not exists charged_points numeric(16, 6) not null default 0;
alter table public.grsai_proxy_jobs add column if not exists refunded_points numeric(16, 6) not null default 0;
alter table public.grsai_proxy_jobs add column if not exists result_payload jsonb;
alter table public.grsai_proxy_jobs add column if not exists error_code text;
alter table public.grsai_proxy_jobs add column if not exists created_at timestamptz not null default now();
alter table public.grsai_proxy_jobs add column if not exists settled_at timestamptz;

create unique index if not exists grsai_proxy_jobs_user_idempotency_idx
  on public.grsai_proxy_jobs (user_id, idempotency_key);
create unique index if not exists grsai_proxy_jobs_upstream_idx
  on public.grsai_proxy_jobs (upstream_job_id)
  where upstream_job_id is not null;

alter table public.grsai_synced_models enable row level security;
alter table public.grsai_proxy_jobs enable row level security;
revoke all on table public.grsai_synced_models from public, anon, authenticated;
revoke all on table public.grsai_proxy_jobs from public, anon, authenticated;
grant all on table public.grsai_synced_models to service_role;
grant all on table public.grsai_proxy_jobs to service_role;

create table if not exists public.grsai_catalog_sync_lock (
  id text primary key
);
insert into public.grsai_catalog_sync_lock (id) values ('default') on conflict (id) do nothing;
alter table public.grsai_catalog_sync_lock add column if not exists locked_until timestamptz;
alter table public.grsai_catalog_sync_lock enable row level security;
revoke all on table public.grsai_catalog_sync_lock from public, anon, authenticated;
grant all on table public.grsai_catalog_sync_lock to service_role;

create or replace function public.try_grsai_catalog_sync_lock()
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_updated int;
begin
  update public.grsai_catalog_sync_lock
  set locked_until = now() + interval '5 minutes'
  where id = 'default'
    and (locked_until is null or locked_until < now());
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

create or replace function public.release_grsai_catalog_sync_lock()
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update public.grsai_catalog_sync_lock set locked_until = null where id = 'default';
end;
$$;

revoke all on function public.try_grsai_catalog_sync_lock() from public, anon, authenticated;
revoke all on function public.release_grsai_catalog_sync_lock() from public, anon, authenticated;
grant execute on function public.try_grsai_catalog_sync_lock() to service_role;
grant execute on function public.release_grsai_catalog_sync_lock() to service_role;

create or replace function public.reserve_grsai_proxy_credits(
  p_user_id uuid,
  p_api_key_id uuid,
  p_model_id text,
  p_idempotency_key text,
  p_points numeric,
  p_sale_unit text,
  p_job_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_existing public.grsai_proxy_jobs%rowtype;
  v_model public.grsai_synced_models%rowtype;
  v_balance numeric;
begin
  if p_user_id is null or p_job_id is null or p_idempotency_key is null or length(trim(p_idempotency_key)) < 8 then
    raise exception 'invalid_reserve_identity' using errcode = '22023';
  end if;
  if p_points is null or p_points <= 0 then
    raise exception 'invalid_reserve_amount' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_user_id::text), hashtext(p_idempotency_key));
  select * into v_existing
  from public.grsai_proxy_jobs
  where user_id = p_user_id and idempotency_key = p_idempotency_key
  for update;
  if found then
    return jsonb_build_object('replayed', true, 'id', v_existing.id, 'upstream_job_id', v_existing.upstream_job_id, 'status', v_existing.status, 'reserved_points', v_existing.reserved_points);
  end if;

  select * into v_model from public.grsai_synced_models where model_id = p_model_id for update;
  if not found or v_model.sellable is not true or v_model.upstream_status is distinct from 'available' or v_model.cost_rmb is null or v_model.cost_rmb <= 0 then
    raise exception 'model_not_sellable' using errcode = '22023';
  end if;

  select credits_balance into v_balance from public.profiles where id = p_user_id for update;
  if v_balance is null then
    raise exception 'profile_not_found' using errcode = 'P0002';
  end if;
  if v_balance < p_points then
    raise exception 'insufficient_credits' using errcode = 'P0001';
  end if;

  update public.profiles
  set credits_balance = credits_balance - p_points,
      total_credits_used = total_credits_used + p_points,
      updated_at = now()
  where id = p_user_id
  returning credits_balance into v_balance;

  insert into public.credit_ledger (user_id, type, amount, balance_after, reason, reference_id)
  values (p_user_id, 'debit', -p_points, v_balance, 'grsai_proxy_reserve', p_job_id::text);

  insert into public.grsai_proxy_jobs (
    id, user_id, api_key_id, model_id, idempotency_key, status, sale_unit, sale_points, reserved_points
  ) values (
    p_job_id, p_user_id, p_api_key_id, p_model_id, p_idempotency_key, 'reserved', p_sale_unit, p_points, p_points
  );

  return jsonb_build_object('replayed', false, 'id', p_job_id, 'status', 'reserved', 'reserved_points', p_points);
end;
$$;

create or replace function public.settle_grsai_proxy_credits(
  p_job_id uuid,
  p_upstream_job_id text,
  p_result jsonb
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_job public.grsai_proxy_jobs%rowtype;
begin
  select * into v_job from public.grsai_proxy_jobs where id = p_job_id for update;
  if not found then
    raise exception 'job_not_found' using errcode = 'P0002';
  end if;
  if v_job.settled_at is not null then
    return jsonb_build_object('replayed', true, 'charged_points', v_job.charged_points, 'refunded_points', v_job.refunded_points);
  end if;
  update public.grsai_proxy_jobs
  set status = 'succeeded',
      upstream_job_id = coalesce(p_upstream_job_id, upstream_job_id),
      charged_points = reserved_points,
      result_payload = p_result,
      settled_at = now(),
      error_code = null
  where id = p_job_id;
  insert into public.usage_logs (user_id, api_key_id, model, status, credits_charged, request_id, upstream_id)
  values (v_job.user_id, v_job.api_key_id, v_job.model_id, 'succeeded', v_job.reserved_points, v_job.id::text, coalesce(p_upstream_job_id, v_job.upstream_job_id))
  on conflict (request_id) do nothing;
  return jsonb_build_object('replayed', false, 'charged_points', v_job.reserved_points, 'refunded_points', 0);
end;
$$;

create or replace function public.refund_grsai_proxy_credits(
  p_job_id uuid,
  p_status text,
  p_error_code text,
  p_result jsonb
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_job public.grsai_proxy_jobs%rowtype;
  v_refund numeric;
  v_balance numeric;
begin
  if p_status not in ('failed', 'violation', 'cancelled') then
    raise exception 'invalid_refund_status' using errcode = '22023';
  end if;
  select * into v_job from public.grsai_proxy_jobs where id = p_job_id for update;
  if not found then
    raise exception 'job_not_found' using errcode = 'P0002';
  end if;
  if v_job.settled_at is not null then
    return jsonb_build_object('replayed', true, 'charged_points', v_job.charged_points, 'refunded_points', v_job.refunded_points);
  end if;
  v_refund := v_job.reserved_points - v_job.refunded_points - v_job.charged_points;
  if v_refund > 0 then
    update public.profiles
    set credits_balance = credits_balance + v_refund,
        total_credits_used = greatest(0, total_credits_used - v_refund),
        updated_at = now()
    where id = v_job.user_id
    returning credits_balance into v_balance;
    insert into public.credit_ledger (user_id, type, amount, balance_after, reason, reference_id)
    values (v_job.user_id, 'refund', v_refund, v_balance, 'grsai_proxy_' || p_status, v_job.id::text);
  end if;
  update public.grsai_proxy_jobs
  set status = p_status,
      charged_points = 0,
      refunded_points = reserved_points,
      result_payload = p_result,
      error_code = p_error_code,
      settled_at = now()
  where id = p_job_id;
  insert into public.usage_logs (user_id, api_key_id, model, status, credits_charged, request_id, upstream_id, error_code)
  values (v_job.user_id, v_job.api_key_id, v_job.model_id, 'failed', 0, v_job.id::text, v_job.upstream_job_id, p_error_code)
  on conflict (request_id) do nothing;
  return jsonb_build_object('replayed', false, 'charged_points', 0, 'refunded_points', v_job.reserved_points);
end;
$$;

revoke all on function public.reserve_grsai_proxy_credits(uuid, uuid, text, text, numeric, text, uuid) from public, anon, authenticated;
revoke all on function public.settle_grsai_proxy_credits(uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.refund_grsai_proxy_credits(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.reserve_grsai_proxy_credits(uuid, uuid, text, text, numeric, text, uuid) to service_role;
grant execute on function public.settle_grsai_proxy_credits(uuid, text, jsonb) to service_role;
grant execute on function public.refund_grsai_proxy_credits(uuid, text, text, jsonb) to service_role;

commit;
