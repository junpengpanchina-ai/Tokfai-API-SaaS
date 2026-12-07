-- TOK-VIDEO-END-TO-END-01
-- Idempotent video variants, jobs, and credit RPCs.
-- Does not replace record_usage_and_debit or chat/image settlement.

create table if not exists public.video_model_variants (
  id uuid primary key default gen_random_uuid()
);

alter table public.video_model_variants add column if not exists model_id text;
alter table public.video_model_variants add column if not exists variant_key text;
alter table public.video_model_variants add column if not exists provider text default 'grsai';
alter table public.video_model_variants add column if not exists resolution text;
alter table public.video_model_variants add column if not exists min_duration_seconds int;
alter table public.video_model_variants add column if not exists max_duration_seconds int;
alter table public.video_model_variants add column if not exists supports_text boolean not null default true;
alter table public.video_model_variants add column if not exists supports_first_frame boolean not null default false;
alter table public.video_model_variants add column if not exists supports_reference_image boolean not null default false;
alter table public.video_model_variants add column if not exists supports_audio boolean not null default false;
alter table public.video_model_variants add column if not exists sale_unit text;
alter table public.video_model_variants add column if not exists sale_points_per_unit numeric(16, 6);
alter table public.video_model_variants add column if not exists enabled boolean not null default false;
alter table public.video_model_variants add column if not exists created_at timestamptz not null default now();
alter table public.video_model_variants add column if not exists updated_at timestamptz not null default now();

create table if not exists public.video_generation_jobs (
  id uuid primary key default gen_random_uuid()
);

alter table public.video_generation_jobs add column if not exists user_id uuid;
alter table public.video_generation_jobs add column if not exists api_key_id uuid;
alter table public.video_generation_jobs add column if not exists model_id text;
alter table public.video_generation_jobs add column if not exists variant_id uuid;
alter table public.video_generation_jobs add column if not exists idempotency_key text;
alter table public.video_generation_jobs add column if not exists provider text default 'grsai';
alter table public.video_generation_jobs add column if not exists upstream_job_id text;
alter table public.video_generation_jobs add column if not exists status text;
alter table public.video_generation_jobs add column if not exists requested_duration_seconds int;
alter table public.video_generation_jobs add column if not exists billable_units int;
alter table public.video_generation_jobs add column if not exists reserved_points numeric(16, 6) not null default 0;
alter table public.video_generation_jobs add column if not exists charged_points numeric(16, 6) not null default 0;
alter table public.video_generation_jobs add column if not exists refunded_points numeric(16, 6) not null default 0;
alter table public.video_generation_jobs add column if not exists result_url text;
alter table public.video_generation_jobs add column if not exists result_expires_at timestamptz;
alter table public.video_generation_jobs add column if not exists error_code text;
alter table public.video_generation_jobs add column if not exists provider_status text;
alter table public.video_generation_jobs add column if not exists progress int;
alter table public.video_generation_jobs add column if not exists prompt_hash text;
alter table public.video_generation_jobs add column if not exists sale_unit text;
alter table public.video_generation_jobs add column if not exists sale_points_per_unit numeric(16, 6);
alter table public.video_generation_jobs add column if not exists created_at timestamptz not null default now();
alter table public.video_generation_jobs add column if not exists submitted_at timestamptz;
alter table public.video_generation_jobs add column if not exists completed_at timestamptz;
alter table public.video_generation_jobs add column if not exists failed_at timestamptz;
alter table public.video_generation_jobs add column if not exists settled_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'video_model_variants_unit_chk') then
    alter table public.video_model_variants
      add constraint video_model_variants_unit_chk
      check (sale_unit in ('per_second', 'per_request') and sale_points_per_unit > 0);
  end if;
end$$;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'video_model_variants_resolution_chk') then
    alter table public.video_model_variants
      add constraint video_model_variants_resolution_chk
      check (resolution in ('480p', '768p', '1080p'));
  end if;
end$$;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'video_generation_jobs_status_chk') then
    alter table public.video_generation_jobs
      add constraint video_generation_jobs_status_chk
      check (status in ('reserved', 'submitted', 'processing', 'succeeded', 'failed', 'blocked', 'timed_out', 'refunded', 'manual_review'));
  end if;
end$$;

create unique index if not exists video_model_variants_model_key_idx
  on public.video_model_variants (model_id, variant_key);
create unique index if not exists video_generation_jobs_idempotency_idx
  on public.video_generation_jobs (user_id, idempotency_key);
create unique index if not exists video_generation_jobs_upstream_idx
  on public.video_generation_jobs (provider, upstream_job_id)
  where upstream_job_id is not null;
create index if not exists video_generation_jobs_open_idx
  on public.video_generation_jobs (status, created_at)
  where status in ('reserved', 'submitted', 'processing', 'manual_review');

insert into public.models (id, display_name, provider, model_type, enabled, visible)
values ('minimax-h3', 'MiniMax H3', 'grsai', 'video', false, false)
on conflict (id) do nothing;

insert into public.video_model_variants (
  model_id, variant_key, provider, resolution, min_duration_seconds, max_duration_seconds,
  supports_text, supports_first_frame, supports_reference_image, supports_audio,
  sale_unit, sale_points_per_unit, enabled
)
select * from (values
  ('minimax-h3', '480p', 'grsai', '480p', 1, 15, true, true, true, true, 'per_second', 500::numeric, false),
  ('minimax-h3', '768p', 'grsai', '768p', 1, 15, true, true, true, true, 'per_second', 700::numeric, false),
  ('minimax-h3', '1080p', 'grsai', '1080p', 1, 10, true, true, true, true, 'per_second', 1500::numeric, false)
) as seed(model_id, variant_key, provider, resolution, min_duration_seconds, max_duration_seconds, supports_text, supports_first_frame, supports_reference_image, supports_audio, sale_unit, sale_points_per_unit, enabled)
where not exists (
  select 1 from public.video_model_variants existing
  where existing.model_id = seed.model_id and existing.variant_key = seed.variant_key
);

create or replace function public.reserve_video_credits(
  p_user_id uuid,
  p_api_key_id uuid,
  p_model_id text,
  p_variant_id uuid,
  p_idempotency_key text,
  p_duration int,
  p_points numeric,
  p_prompt_hash text,
  p_job_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.video_generation_jobs%rowtype;
  v_variant public.video_model_variants%rowtype;
  v_model_type text;
  v_expected numeric;
  v_balance numeric;
begin
  select * into v_existing
  from public.video_generation_jobs
  where user_id = p_user_id and idempotency_key = p_idempotency_key
  for update;
  if found then
    return jsonb_build_object('replayed', true, 'id', v_existing.id, 'reserved_points', v_existing.reserved_points, 'status', v_existing.status);
  end if;

  select * into v_variant from public.video_model_variants where id = p_variant_id for update;
  if not found or v_variant.enabled is not true then
    raise exception 'variant_not_found' using errcode = 'P0002';
  end if;
  select model_type into v_model_type from public.models where id = v_variant.model_id;
  if v_model_type is distinct from 'video' or p_model_id is distinct from v_variant.model_id then
    raise exception 'model_not_video' using errcode = '22023';
  end if;
  if p_duration < v_variant.min_duration_seconds or p_duration > v_variant.max_duration_seconds then
    raise exception 'invalid_duration' using errcode = '22023';
  end if;
  if v_variant.sale_unit = 'per_second' then
    v_expected := ceil(v_variant.sale_points_per_unit * p_duration);
  elsif v_variant.sale_unit = 'per_request' then
    v_expected := ceil(v_variant.sale_points_per_unit);
  else
    raise exception 'mixed_sale_unit' using errcode = '22023';
  end if;
  if v_expected <> p_points then
    raise exception 'price_mismatch' using errcode = '22023';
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
  values (p_user_id, 'debit', -p_points, v_balance, 'video_reserve', p_job_id::text);

  insert into public.video_generation_jobs (
    id, user_id, api_key_id, model_id, variant_id, idempotency_key, provider, status,
    requested_duration_seconds, billable_units, reserved_points, prompt_hash, sale_unit, sale_points_per_unit
  ) values (
    p_job_id, p_user_id, p_api_key_id, p_model_id, p_variant_id, p_idempotency_key, 'grsai', 'reserved',
    p_duration,
    case when v_variant.sale_unit = 'per_second' then p_duration else 1 end,
    p_points, p_prompt_hash, v_variant.sale_unit, v_variant.sale_points_per_unit
  );
  return jsonb_build_object('replayed', false, 'id', p_job_id, 'reserved_points', p_points, 'status', 'reserved');
end;
$$;

create or replace function public.settle_video_credits(
  p_job_id uuid,
  p_charged numeric,
  p_result_url text,
  p_result_expires_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_job public.video_generation_jobs%rowtype;
  v_refund numeric;
  v_balance numeric;
begin
  select * into v_job from public.video_generation_jobs where id = p_job_id for update;
  if not found then
    raise exception 'job_not_found' using errcode = 'P0002';
  end if;
  if v_job.status in ('succeeded', 'failed', 'blocked', 'timed_out', 'refunded') or v_job.settled_at is not null then
    return jsonb_build_object('replayed', true, 'charged_points', v_job.charged_points, 'refunded_points', v_job.refunded_points);
  end if;
  if p_result_url is null or length(trim(p_result_url)) = 0 then
    raise exception 'missing_result_url' using errcode = '22023';
  end if;
  if p_charged < 0 or p_charged > v_job.reserved_points then
    raise exception 'invalid_charge' using errcode = '22023';
  end if;
  v_refund := v_job.reserved_points - p_charged - v_job.refunded_points;
  if v_refund > 0 then
    update public.profiles
    set credits_balance = credits_balance + v_refund,
        total_credits_used = greatest(0, total_credits_used - v_refund),
        updated_at = now()
    where id = v_job.user_id
    returning credits_balance into v_balance;
    insert into public.credit_ledger (user_id, type, amount, balance_after, reason, reference_id)
    values (v_job.user_id, 'refund', v_refund, v_balance, 'video_settle_difference', v_job.id::text);
  end if;
  update public.video_generation_jobs
  set status = 'succeeded',
      charged_points = p_charged,
      refunded_points = refunded_points + greatest(v_refund, 0),
      result_url = p_result_url,
      result_expires_at = p_result_expires_at,
      completed_at = now(),
      settled_at = now(),
      error_code = null
  where id = p_job_id;
  insert into public.usage_logs (user_id, api_key_id, model, status, credits_charged, request_id, upstream_id)
  values (v_job.user_id, v_job.api_key_id, v_job.model_id, 'succeeded', p_charged, v_job.id::text, v_job.upstream_job_id)
  on conflict (request_id) do nothing;
  return jsonb_build_object('replayed', false, 'charged_points', p_charged, 'refunded_points', greatest(v_refund, 0));
end;
$$;

create or replace function public.refund_video_credits(
  p_job_id uuid,
  p_status text,
  p_error_code text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_job public.video_generation_jobs%rowtype;
  v_refund numeric;
  v_balance numeric;
begin
  if p_status not in ('failed', 'blocked', 'timed_out') then
    raise exception 'invalid_refund_status' using errcode = '22023';
  end if;
  select * into v_job from public.video_generation_jobs where id = p_job_id for update;
  if not found then
    raise exception 'job_not_found' using errcode = 'P0002';
  end if;
  if v_job.status in ('succeeded', 'failed', 'blocked', 'timed_out', 'refunded') or v_job.settled_at is not null then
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
    values (v_job.user_id, 'refund', v_refund, v_balance, 'video_' || p_status, v_job.id::text);
  end if;
  update public.video_generation_jobs
  set status = p_status,
      charged_points = 0,
      refunded_points = reserved_points,
      failed_at = now(),
      settled_at = now(),
      error_code = p_error_code
  where id = p_job_id;
  insert into public.usage_logs (user_id, api_key_id, model, status, credits_charged, request_id, upstream_id, error_code)
  values (v_job.user_id, v_job.api_key_id, v_job.model_id, 'failed', 0, v_job.id::text, v_job.upstream_job_id, p_error_code)
  on conflict (request_id) do nothing;
  return jsonb_build_object('replayed', false, 'charged_points', 0, 'refunded_points', v_job.reserved_points);
end;
$$;

revoke all on function public.reserve_video_credits(uuid, uuid, text, uuid, text, int, numeric, text, uuid) from public, anon, authenticated;
revoke all on function public.settle_video_credits(uuid, numeric, text, timestamptz) from public, anon, authenticated;
revoke all on function public.refund_video_credits(uuid, text, text) from public, anon, authenticated;
grant execute on function public.reserve_video_credits(uuid, uuid, text, uuid, text, int, numeric, text, uuid) to service_role;
grant execute on function public.settle_video_credits(uuid, numeric, text, timestamptz) to service_role;
grant execute on function public.refund_video_credits(uuid, text, text) to service_role;

alter table public.video_model_variants enable row level security;
alter table public.video_generation_jobs enable row level security;
revoke all on table public.video_model_variants from public, anon, authenticated;
revoke all on table public.video_generation_jobs from public, anon, authenticated;
grant all on table public.video_model_variants to service_role;
grant all on table public.video_generation_jobs to service_role;
