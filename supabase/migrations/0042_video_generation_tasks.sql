-- TOK-VIDEO-01A/01B — minimax-h3 video async tasks + reserve/settle/release RPCs.
-- Additive only. Does not alter Stripe, chat, responses, or image Golden Paths.
-- Do NOT apply to production from this task — migration is repo-only.
--
-- TOK-VIDEO-01B tenant isolation:
--   UNIQUE(user_id, request_id) — same request_id may exist across users.
--   settle/release require p_user_id.
--   ledger refs: video_reserve:<user_id>:<request_id> / video_release:<user_id>:<request_id>
-- State machine: queued → submitting → processing → succeeded|failed|timeout

-- =============================================================================
-- Optional catalog widen (safe / idempotent)
-- =============================================================================

do $$
begin
  if exists (
    select 1 from pg_constraint
    where conname = 'model_pricing_billing_type_check'
      and conrelid = 'public.model_pricing'::regclass
  ) then
    alter table public.model_pricing drop constraint model_pricing_billing_type_check;
  end if;
  alter table public.model_pricing
    add constraint model_pricing_billing_type_check
    check (billing_type in ('chat', 'image', 'video'));
exception
  when others then
    null;
end$$;

do $$
begin
  if exists (
    select 1 from pg_constraint
    where conname = 'model_pricing_billing_mode_check'
      and conrelid = 'public.model_pricing'::regclass
  ) then
    alter table public.model_pricing drop constraint model_pricing_billing_mode_check;
  end if;
  alter table public.model_pricing
    add constraint model_pricing_billing_mode_check
    check (
      billing_mode is null
      or billing_mode in ('token', 'per_image', 'per_second_video')
    );
exception
  when others then
    null;
end$$;

-- =============================================================================
-- video_generation_tasks
-- =============================================================================

create table if not exists public.video_generation_tasks (
  id                      uuid primary key default gen_random_uuid(),
  request_id              text not null,
  user_id                 uuid not null references auth.users (id) on delete cascade,
  api_key_id              uuid references public.api_keys (id) on delete set null,
  tenant_id               uuid,
  provider                text not null default 'video_grsai',
  model                   text not null,
  upstream_task_id        text,
  status                  text not null default 'queued',
  prompt                  text not null,
  resolution              text not null,
  duration                int not null,
  reserved_credits        numeric(20, 6) not null default 0,
  final_credits           numeric(20, 6) not null default 0,
  refunded_credits        numeric(20, 6) not null default 0,
  billing_status          text not null default 'none',
  result_url              text,
  upstream_status         text,
  upstream_usage          jsonb,
  needs_reconcile         boolean not null default false,
  reconcile_delta         numeric(20, 6),
  error_code              text,
  error_message           text,
  submission_started_at   timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  completed_at            timestamptz,

  constraint video_generation_tasks_user_request_unique unique (user_id, request_id),
  constraint video_generation_tasks_status_check check (
    status in ('queued', 'submitting', 'processing', 'succeeded', 'failed', 'timeout')
  ),
  constraint video_generation_tasks_resolution_check check (
    resolution in ('480p', '768p', '1080p')
  ),
  constraint video_generation_tasks_duration_check check (
    duration >= 1 and duration <= 15
  ),
  constraint video_generation_tasks_billing_status_check check (
    billing_status in ('none', 'reserved', 'settled', 'released')
  )
);

-- Idempotent upgrades for environments that already created an older 0042 draft.
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conname = 'video_generation_tasks_request_id_unique'
      and conrelid = 'public.video_generation_tasks'::regclass
  ) then
    alter table public.video_generation_tasks
      drop constraint video_generation_tasks_request_id_unique;
  end if;
exception
  when others then null;
end$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'video_generation_tasks_user_request_unique'
      and conrelid = 'public.video_generation_tasks'::regclass
  ) then
    alter table public.video_generation_tasks
      add constraint video_generation_tasks_user_request_unique unique (user_id, request_id);
  end if;
exception
  when others then null;
end$$;

do $$
begin
  alter table public.video_generation_tasks
    drop constraint if exists video_generation_tasks_status_check;
  alter table public.video_generation_tasks
    add constraint video_generation_tasks_status_check check (
      status in ('queued', 'submitting', 'processing', 'succeeded', 'failed', 'timeout')
    );
exception
  when others then null;
end$$;

alter table public.video_generation_tasks
  add column if not exists submission_started_at timestamptz;

create unique index if not exists video_generation_tasks_upstream_task_id_uidx
  on public.video_generation_tasks (upstream_task_id)
  where upstream_task_id is not null
    and length(upstream_task_id) > 0;

create index if not exists video_generation_tasks_user_id_created_at_idx
  on public.video_generation_tasks (user_id, created_at desc);

create index if not exists video_generation_tasks_status_idx
  on public.video_generation_tasks (status)
  where status in ('queued', 'submitting', 'processing');

-- Refund ledger idempotency for video releases
-- (reference_id = video_release:<user_id>:<request_id>).
create unique index if not exists credit_ledger_refund_ref_idx
  on public.credit_ledger (reference_id)
  where type = 'refund' and reference_id is not null;

alter table public.video_generation_tasks enable row level security;

drop policy if exists "video_generation_tasks_select_own" on public.video_generation_tasks;
create policy "video_generation_tasks_select_own"
  on public.video_generation_tasks for select
  using (auth.uid() = user_id);

-- No INSERT/UPDATE/DELETE policies for authenticated — service_role only (DMIT).

comment on table public.video_generation_tasks is
  'TOK-VIDEO-01A/01B async video jobs. Writes via service_role RPCs only. Idempotency scoped by (user_id, request_id).';

-- =============================================================================
-- RPC: reserve_video_credits
-- Atomically: idempotent by (user_id, request_id), balance check, insert, debit.
-- =============================================================================

create or replace function public.reserve_video_credits(
  p_request_id       text,
  p_user_id          uuid,
  p_api_key_id       uuid,
  p_provider         text,
  p_model            text,
  p_prompt           text,
  p_resolution       text,
  p_duration         int,
  p_reserved_credits numeric,
  p_tenant_id        uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing        public.video_generation_tasks%rowtype;
  v_balance         numeric;
  v_new_balance     numeric;
  v_reference_id    text;
  v_task            public.video_generation_tasks%rowtype;
begin
  if p_request_id is null or length(trim(p_request_id)) = 0 then
    raise exception 'missing_request_id' using errcode = '22023';
  end if;
  if p_user_id is null then
    raise exception 'missing_user_id' using errcode = '22023';
  end if;
  if p_reserved_credits is null or p_reserved_credits <= 0 then
    raise exception 'invalid_reserved_credits' using errcode = '22023';
  end if;

  -- Tenant-scoped lookup — different users may share the same request_id.
  select * into v_existing
  from public.video_generation_tasks
  where user_id = p_user_id
    and request_id = p_request_id;

  if v_existing.id is not null then
    return jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'task', to_jsonb(v_existing)
    );
  end if;

  v_reference_id := 'video_reserve:' || p_user_id::text || ':' || p_request_id;

  -- Already reserved in ledger but task missing (partial failure) → treat as replay guard.
  if exists (
    select 1 from public.credit_ledger
    where type = 'debit' and reference_id = v_reference_id
  ) then
    raise exception 'video_reserve_ledger_exists' using errcode = '23505';
  end if;

  select credits_balance into v_balance
  from public.profiles
  where id = p_user_id
  for update;

  if v_balance is null then
    raise exception 'profile_not_found' using errcode = 'P0002';
  end if;

  if v_balance < p_reserved_credits then
    raise exception 'insufficient_credits' using errcode = 'P0001';
  end if;

  v_new_balance := v_balance - p_reserved_credits;

  update public.profiles set
    credits_balance    = v_new_balance,
    total_credits_used = coalesce(total_credits_used, 0) + p_reserved_credits,
    updated_at         = now()
  where id = p_user_id;

  insert into public.credit_ledger (
    user_id, type, amount, balance_after, reason, reference_id
  ) values (
    p_user_id,
    'debit',
    -p_reserved_credits,
    v_new_balance,
    'Video generation reserve',
    v_reference_id
  );

  insert into public.video_generation_tasks (
    request_id,
    user_id,
    api_key_id,
    tenant_id,
    provider,
    model,
    status,
    prompt,
    resolution,
    duration,
    reserved_credits,
    billing_status
  ) values (
    p_request_id,
    p_user_id,
    p_api_key_id,
    p_tenant_id,
    coalesce(nullif(trim(p_provider), ''), 'video_grsai'),
    p_model,
    'queued',
    p_prompt,
    p_resolution,
    p_duration,
    p_reserved_credits,
    'reserved'
  )
  returning * into v_task;

  return jsonb_build_object(
    'ok', true,
    'idempotent_replay', false,
    'balance_after', v_new_balance,
    'task', to_jsonb(v_task)
  );
exception
  when unique_violation then
    -- Race on UNIQUE(user_id, request_id) — reload own row only.
    select * into v_existing
    from public.video_generation_tasks
    where user_id = p_user_id
      and request_id = p_request_id;
    if v_existing.id is not null then
      return jsonb_build_object(
        'ok', true,
        'idempotent_replay', true,
        'task', to_jsonb(v_existing)
      );
    end if;
    raise;
end;
$$;

revoke all on function public.reserve_video_credits(
  text, uuid, uuid, text, text, text, text, int, numeric, uuid
) from public, anon, authenticated;
grant execute on function public.reserve_video_credits(
  text, uuid, uuid, text, text, text, text, int, numeric, uuid
) to service_role;

-- =============================================================================
-- RPC: settle_video_task — convert reserve to final consumption (no second debit)
-- Requires p_user_id — never operate by request_id alone.
-- =============================================================================

create or replace function public.settle_video_task(
  p_request_id      text,
  p_user_id         uuid,
  p_final_credits   numeric,
  p_result_url      text default null,
  p_upstream_status text default null,
  p_upstream_usage  jsonb default null,
  p_needs_reconcile boolean default false,
  p_reconcile_delta numeric default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_task public.video_generation_tasks%rowtype;
  v_final numeric;
begin
  if p_request_id is null or length(trim(p_request_id)) = 0 then
    raise exception 'missing_request_id' using errcode = '22023';
  end if;
  if p_user_id is null then
    raise exception 'missing_user_id' using errcode = '22023';
  end if;

  select * into v_task
  from public.video_generation_tasks
  where user_id = p_user_id
    and request_id = p_request_id
  for update;

  if v_task.id is null then
    raise exception 'video_task_not_found' using errcode = 'P0002';
  end if;

  if v_task.billing_status = 'settled' and v_task.status = 'succeeded' then
    return jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'task', to_jsonb(v_task)
    );
  end if;

  if v_task.billing_status = 'released' then
    raise exception 'video_task_already_released' using errcode = '22023';
  end if;

  if v_task.billing_status <> 'reserved' then
    raise exception 'video_task_not_reserved' using errcode = '22023';
  end if;

  -- Customer charge capped at reserved amount — never silent overcharge.
  v_final := least(
    coalesce(p_final_credits, v_task.reserved_credits),
    v_task.reserved_credits
  );
  if v_final < 0 then
    v_final := 0;
  end if;

  update public.video_generation_tasks set
    status           = 'succeeded',
    billing_status   = 'settled',
    final_credits    = v_final,
    result_url       = coalesce(p_result_url, result_url),
    upstream_status  = coalesce(p_upstream_status, upstream_status),
    upstream_usage   = coalesce(p_upstream_usage, upstream_usage),
    needs_reconcile  = coalesce(p_needs_reconcile, needs_reconcile),
    reconcile_delta  = coalesce(p_reconcile_delta, reconcile_delta),
    error_code       = null,
    error_message    = null,
    completed_at     = coalesce(completed_at, now()),
    updated_at       = now()
  where id = v_task.id
    and user_id = p_user_id
  returning * into v_task;

  return jsonb_build_object(
    'ok', true,
    'idempotent_replay', false,
    'task', to_jsonb(v_task)
  );
end;
$$;

-- Drop prior signature without p_user_id if present.
do $$
begin
  execute 'revoke all on function public.settle_video_task(text, numeric, text, text, jsonb, boolean, numeric) from public, anon, authenticated, service_role';
  execute 'drop function if exists public.settle_video_task(text, numeric, text, text, jsonb, boolean, numeric)';
exception
  when others then null;
end$$;

revoke all on function public.settle_video_task(
  text, uuid, numeric, text, text, jsonb, boolean, numeric
) from public, anon, authenticated;
grant execute on function public.settle_video_task(
  text, uuid, numeric, text, text, jsonb, boolean, numeric
) to service_role;

-- =============================================================================
-- RPC: release_video_credits — refund reserved credits once
-- Requires p_user_id — never operate by request_id alone.
-- =============================================================================

create or replace function public.release_video_credits(
  p_request_id            text,
  p_user_id               uuid,
  p_status                text default 'failed',
  p_error_code            text default null,
  p_error_message         text default null,
  -- When true, refund only a still-queued reservation that never entered
  -- submitting. A concurrent submit that already moved the row must not refund.
  p_require_unsubmitted   boolean default false
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_task         public.video_generation_tasks%rowtype;
  v_balance      numeric;
  v_new_balance  numeric;
  v_reference_id text;
  v_status       text;
begin
  if p_request_id is null or length(trim(p_request_id)) = 0 then
    raise exception 'missing_request_id' using errcode = '22023';
  end if;
  if p_user_id is null then
    raise exception 'missing_user_id' using errcode = '22023';
  end if;

  v_status := case
    when p_status in ('failed', 'timeout') then p_status
    else 'failed'
  end;

  select * into v_task
  from public.video_generation_tasks
  where user_id = p_user_id
    and request_id = p_request_id
  for update;

  if v_task.id is null then
    raise exception 'video_task_not_found' using errcode = 'P0002';
  end if;

  if v_task.billing_status = 'released' then
    return jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'task', to_jsonb(v_task)
    );
  end if;

  if v_task.billing_status = 'settled' then
    raise exception 'video_task_already_settled' using errcode = '22023';
  end if;

  -- Stale-queued recovery must re-check under the row lock. If submit already
  -- started, leave credits reserved.
  if coalesce(p_require_unsubmitted, false)
     and (
       v_task.upstream_task_id is not null
       or v_task.submission_started_at is not null
       or v_task.status is distinct from 'queued'
     ) then
    return jsonb_build_object(
      'ok', true,
      'released', false,
      'idempotent_replay', true,
      'task', to_jsonb(v_task)
    );
  end if;

  if v_task.billing_status <> 'reserved' then
    raise exception 'video_task_not_reserved' using errcode = '22023';
  end if;

  v_reference_id := 'video_release:' || p_user_id::text || ':' || p_request_id;

  if v_task.reserved_credits > 0
     and not exists (
       select 1 from public.credit_ledger
       where type = 'refund' and reference_id = v_reference_id
     ) then
    select credits_balance into v_balance
    from public.profiles
    where id = v_task.user_id
    for update;

    if v_balance is null then
      raise exception 'profile_not_found' using errcode = 'P0002';
    end if;

    v_new_balance := v_balance + v_task.reserved_credits;

    update public.profiles set
      credits_balance    = v_new_balance,
      total_credits_used = greatest(
        coalesce(total_credits_used, 0) - v_task.reserved_credits,
        0
      ),
      updated_at         = now()
    where id = v_task.user_id;

    insert into public.credit_ledger (
      user_id, type, amount, balance_after, reason, reference_id
    ) values (
      v_task.user_id,
      'refund',
      v_task.reserved_credits,
      v_new_balance,
      'Video generation release',
      v_reference_id
    );
  end if;

  update public.video_generation_tasks set
    status            = v_status,
    billing_status    = 'released',
    refunded_credits  = reserved_credits,
    final_credits     = 0,
    error_code        = coalesce(p_error_code, error_code),
    error_message     = coalesce(p_error_message, error_message),
    completed_at      = coalesce(completed_at, now()),
    updated_at        = now()
  where id = v_task.id
    and user_id = p_user_id
  returning * into v_task;

  return jsonb_build_object(
    'ok', true,
    'idempotent_replay', false,
    'task', to_jsonb(v_task)
  );
end;
$$;

do $$
begin
  execute 'revoke all on function public.release_video_credits(text, text, text, text) from public, anon, authenticated, service_role';
  execute 'drop function if exists public.release_video_credits(text, text, text, text)';
exception
  when others then null;
end$$;

do $$
begin
  execute 'revoke all on function public.release_video_credits(text, uuid, text, text, text) from public, anon, authenticated, service_role';
  execute 'drop function if exists public.release_video_credits(text, uuid, text, text, text)';
exception
  when others then null;
end$$;

revoke all on function public.release_video_credits(
  text, uuid, text, text, text, boolean
) from public, anon, authenticated;
grant execute on function public.release_video_credits(
  text, uuid, text, text, text, boolean
) to service_role;

-- Seed catalog row for minimax-h3 — gated off until real upstream probe (TOK-VIDEO-01B).
insert into public.models (
  id, display_name, provider, model_type, enabled, visible, sort_order, owned_by
) values (
  'minimax-h3', 'MiniMax H3', 'grsai', 'video', false, false, 410, 'tokfai'
)
on conflict (id) do update set
  display_name = excluded.display_name,
  model_type   = 'video',
  enabled      = false,
  visible      = false,
  updated_at   = now();

insert into public.model_pricing (
  model_id,
  billing_type,
  billing_mode,
  input_credits_per_million_tokens,
  output_credits_per_million_tokens,
  image_credits_per_generation,
  markup_ratio,
  enabled,
  visible,
  upstream_cost_note
) values (
  'minimax-h3',
  'video',
  'per_second_video',
  0,
  0,
  0,
  1,
  false,
  false,
  'TOK-VIDEO-01B: per-second rates in dmit-api videos/videoPricing.ts. Gated by TOKFAI_VIDEO_MINIMAX_H3_ENABLED.'
)
on conflict (model_id) do update set
  billing_type = 'video',
  billing_mode = 'per_second_video',
  enabled = false,
  visible = false,
  updated_at = now();
