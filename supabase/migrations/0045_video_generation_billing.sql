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

-- Draft only. 500/700/1500 points are not cleared for sale.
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
set search_path = pg_catalog, public
as $$
declare
  v_existing public.video_generation_jobs%rowtype;
  v_variant public.video_model_variants%rowtype;
  v_model_type text;
  v_expected numeric;
  v_balance numeric;
begin
  if p_user_id is null or p_job_id is null or p_idempotency_key is null or length(trim(p_idempotency_key)) < 8 then
    raise exception 'invalid_reserve_identity' using errcode = '22023';
  end if;
  if p_points is null or p_points <= 0 or p_duration is null or p_duration <= 0 then
    raise exception 'invalid_reserve_amount' using errcode = '22023';
  end if;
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
set search_path = pg_catalog, public
as $$
declare
  v_job public.video_generation_jobs%rowtype;
  v_refund numeric;
  v_balance numeric;
begin
  if p_job_id is null or p_charged is null or p_charged <= 0 then
    raise exception 'invalid_charge' using errcode = '22023';
  end if;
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
  if p_charged > v_job.reserved_points then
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

create or replace function public.record_video_submission(
  p_job_id uuid,
  p_upstream_job_id text,
  p_provider_status text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_job public.video_generation_jobs%rowtype;
begin
  if p_job_id is null or p_upstream_job_id is null or length(trim(p_upstream_job_id)) = 0 then
    raise exception 'invalid_submission_identity' using errcode = '22023';
  end if;
  select * into v_job from public.video_generation_jobs where id = p_job_id for update;
  if not found then
    raise exception 'job_not_found' using errcode = 'P0002';
  end if;
  if v_job.upstream_job_id is not null then
    if v_job.upstream_job_id is distinct from p_upstream_job_id then
      raise exception 'upstream_job_conflict' using errcode = '23505';
    end if;
    return jsonb_build_object('replayed', true, 'id', v_job.id, 'status', v_job.status);
  end if;
  if v_job.status in ('succeeded', 'failed', 'blocked', 'timed_out', 'refunded') or v_job.settled_at is not null then
    return jsonb_build_object('replayed', true, 'id', v_job.id, 'status', v_job.status);
  end if;
  update public.video_generation_jobs
  set status = 'submitted',
      upstream_job_id = p_upstream_job_id,
      provider_status = p_provider_status,
      submitted_at = coalesce(submitted_at, now()),
      error_code = null
  where id = p_job_id;
  return jsonb_build_object('replayed', false, 'id', v_job.id, 'status', 'submitted');
end;
$$;

create or replace function public.refund_video_credits(
  p_job_id uuid,
  p_status text,
  p_error_code text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_job public.video_generation_jobs%rowtype;
  v_refund numeric;
  v_balance numeric;
begin
  if p_job_id is null then
    raise exception 'invalid_refund_job' using errcode = '22023';
  end if;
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
  if v_refund < 0 then
    raise exception 'invalid_refund_amount' using errcode = '22023';
  end if;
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
revoke all on function public.record_video_submission(uuid, text, text) from public, anon, authenticated;
revoke all on function public.settle_video_credits(uuid, numeric, text, timestamptz) from public, anon, authenticated;
revoke all on function public.refund_video_credits(uuid, text, text) from public, anon, authenticated;
grant execute on function public.reserve_video_credits(uuid, uuid, text, uuid, text, int, numeric, text, uuid) to service_role;
grant execute on function public.record_video_submission(uuid, text, text) to service_role;
grant execute on function public.settle_video_credits(uuid, numeric, text, timestamptz) to service_role;
grant execute on function public.refund_video_credits(uuid, text, text) to service_role;

alter table public.video_model_variants enable row level security;
alter table public.video_generation_jobs enable row level security;
revoke all on table public.video_model_variants from public, anon, authenticated;
revoke all on table public.video_generation_jobs from public, anon, authenticated;
grant all on table public.video_model_variants to service_role;
grant all on table public.video_generation_jobs to service_role;

-- No client policy can update billing columns. service_role bypasses RLS and is the only writer.
comment on table public.video_generation_jobs is
  'Service-role billing state. Clients cannot select or update reserved, charged, or refunded points.';

create table if not exists public.video_profit_policy (
  id text primary key,
  target_gross_margin numeric(8, 6) not null,
  updated_at timestamptz not null default now(),
  constraint video_profit_policy_margin_chk check (target_gross_margin > 0 and target_gross_margin < 0.80)
);
insert into public.video_profit_policy (id, target_gross_margin)
values ('default', 0.30)
on conflict (id) do nothing;

create table if not exists public.video_rollout_gate (
  id text primary key,
  last_smoke_passed_at timestamptz,
  billing_consistency_clear boolean not null default false,
  updated_at timestamptz not null default now()
);
insert into public.video_rollout_gate (id, last_smoke_passed_at, billing_consistency_clear)
values ('default', null, false)
on conflict (id) do nothing;

alter table public.video_profit_policy enable row level security;
alter table public.video_rollout_gate enable row level security;
revoke all on table public.video_profit_policy from public, anon, authenticated;
revoke all on table public.video_rollout_gate from public, anon, authenticated;
grant all on table public.video_profit_policy to service_role;
grant all on table public.video_rollout_gate to service_role;

create or replace function public.video_variant_profit_block(
  p_model_id text,
  p_variant_key text,
  p_sale_unit text,
  p_sale_points numeric
) returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_target numeric;
  v_rate numeric;
  v_cost numeric;
  v_revenue numeric;
  v_profit numeric;
  v_min numeric;
begin
  if p_sale_unit is null or p_sale_unit not in ('per_second', 'per_request') then
    return 'sale_unit_missing';
  end if;
  if p_sale_points is null or p_sale_points <= 0 then
    return 'sale_price_missing';
  end if;
  select max(credits * 100.0 / amount_cents) into v_rate
  from public.recharge_plans
  where enabled is true
    and visible is true
    and archived_at is null
    and lower(coalesce(currency, 'cny')) = 'cny'
    and amount_cents > 0
    and credits > 0;
  if v_rate is null or v_rate <= 0 then
    return 'recharge_plan_missing';
  end if;
  select video_rmb_per_unit into v_cost
  from public.model_cost_versions
  where model_id = p_model_id
    and cost_kind = 'video'
    and video_variant_key = p_variant_key
    and video_unit = p_sale_unit
    and video_rmb_per_unit > 0
    and effective_from <= now()
  order by effective_from desc nulls last
  limit 1;
  if v_cost is null then
    return 'upstream_cost_missing';
  end if;
  select target_gross_margin into v_target from public.video_profit_policy where id = 'default';
  if v_target is null or v_target <= 0 or v_target >= 0.80 then
    v_target := 0.30;
  end if;
  v_revenue := p_sale_points / v_rate;
  v_profit := v_revenue - v_cost;
  if v_profit <= 0 then
    return 'negative_margin';
  end if;
  v_min := ceil(v_cost / (1 - v_target) * v_rate);
  if p_sale_points < v_min then
    return 'margin_below_floor';
  end if;
  return null;
end;
$$;

revoke all on function public.video_variant_profit_block(text, text, text, numeric) from public, anon, authenticated;
grant execute on function public.video_variant_profit_block(text, text, text, numeric) to service_role;

create or replace function public.video_variant_enforce_profit()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_block text;
begin
  if new.enabled is true then
    v_block := public.video_variant_profit_block(new.model_id, new.variant_key, new.sale_unit, new.sale_points_per_unit);
    if v_block is not null then
      raise exception '%', v_block using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists video_variant_enforce_profit on public.video_model_variants;
create trigger video_variant_enforce_profit
  before insert or update on public.video_model_variants
  for each row
  execute function public.video_variant_enforce_profit();

revoke all on function public.video_variant_enforce_profit() from public, anon, authenticated;

update public.video_model_variants
set enabled = false, updated_at = now()
where model_id = 'minimax-h3'
  and variant_key in ('480p', '768p', '1080p')
  and sale_points_per_unit in (500, 700, 1500)
  and enabled is true;
