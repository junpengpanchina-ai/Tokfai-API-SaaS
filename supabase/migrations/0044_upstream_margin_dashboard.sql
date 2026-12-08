-- =============================================================================
-- TOK-UPSTREAM-MARGIN-DASHBOARD-01
-- Admin-entered GRSAI purchase batches and model cost versions.
-- Does not alter model_pricing, credit_ledger, or debit RPCs.
-- Does not reuse migration number 0043.
-- =============================================================================

create table if not exists public.upstream_purchase_batches (
  id uuid primary key default gen_random_uuid()
);

alter table public.upstream_purchase_batches add column if not exists provider text;
alter table public.upstream_purchase_batches add column if not exists paid_rmb numeric(16, 6);
alter table public.upstream_purchase_batches add column if not exists upstream_credits numeric(20, 6);
alter table public.upstream_purchase_batches add column if not exists payment_fee_rmb numeric(16, 6) default 0;
alter table public.upstream_purchase_batches add column if not exists fx_loss_rmb numeric(16, 6) default 0;
alter table public.upstream_purchase_batches add column if not exists purchased_at timestamptz;
alter table public.upstream_purchase_batches add column if not exists note text;
alter table public.upstream_purchase_batches add column if not exists voucher_ref text;
alter table public.upstream_purchase_batches add column if not exists created_by uuid;
alter table public.upstream_purchase_batches add column if not exists created_at timestamptz not null default now();
alter table public.upstream_purchase_batches add column if not exists idempotency_key text;

create table if not exists public.model_cost_versions (
  id uuid primary key default gen_random_uuid()
);

alter table public.model_cost_versions add column if not exists model_id text;
alter table public.model_cost_versions add column if not exists cost_kind text;
alter table public.model_cost_versions add column if not exists input_rmb_per_million numeric(16, 6);
alter table public.model_cost_versions add column if not exists output_rmb_per_million numeric(16, 6);
alter table public.model_cost_versions add column if not exists cached_rmb_per_million numeric(16, 6);
alter table public.model_cost_versions add column if not exists image_rmb_per_generation numeric(16, 6);
alter table public.model_cost_versions add column if not exists video_variant_key text;
alter table public.model_cost_versions add column if not exists video_unit text;
alter table public.model_cost_versions add column if not exists video_rmb_per_unit numeric(16, 6);
alter table public.model_cost_versions add column if not exists effective_from timestamptz;
alter table public.model_cost_versions add column if not exists source text;
alter table public.model_cost_versions add column if not exists created_by uuid;
alter table public.model_cost_versions add column if not exists created_at timestamptz not null default now();
alter table public.model_cost_versions add column if not exists idempotency_key text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'upstream_purchase_batches_provider_chk'
      and conrelid = 'public.upstream_purchase_batches'::regclass
  ) then
    alter table public.upstream_purchase_batches
      add constraint upstream_purchase_batches_provider_chk
      check (provider = 'grsai');
  end if;
end$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'upstream_purchase_batches_amounts_chk'
      and conrelid = 'public.upstream_purchase_batches'::regclass
  ) then
    alter table public.upstream_purchase_batches
      add constraint upstream_purchase_batches_amounts_chk
      check (
        paid_rmb >= 0
        and payment_fee_rmb >= 0
        and fx_loss_rmb >= 0
        and upstream_credits > 0
      );
  end if;
end$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'upstream_purchase_batches_voucher_len_chk'
      and conrelid = 'public.upstream_purchase_batches'::regclass
  ) then
    alter table public.upstream_purchase_batches
      add constraint upstream_purchase_batches_voucher_len_chk
      check (voucher_ref is null or char_length(voucher_ref) <= 80);
  end if;
end$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'model_cost_versions_kind_chk'
      and conrelid = 'public.model_cost_versions'::regclass
  ) then
    alter table public.model_cost_versions
      add constraint model_cost_versions_kind_chk
      check (cost_kind in ('chat', 'image', 'video'));
  end if;
end$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'model_cost_versions_source_chk'
      and conrelid = 'public.model_cost_versions'::regclass
  ) then
    alter table public.model_cost_versions
      add constraint model_cost_versions_source_chk
      check (source in ('manual', 'invoice', 'provider_statement'));
  end if;
end$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'model_cost_versions_video_unit_chk'
      and conrelid = 'public.model_cost_versions'::regclass
  ) then
    alter table public.model_cost_versions
      add constraint model_cost_versions_video_unit_chk
      check (video_unit is null or video_unit in ('per_second', 'per_request'));
  end if;
end$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'model_cost_versions_shape_chk'
      and conrelid = 'public.model_cost_versions'::regclass
  ) then
    alter table public.model_cost_versions
      add constraint model_cost_versions_shape_chk
      check (
        (
          cost_kind = 'chat'
          and image_rmb_per_generation is null
          and video_variant_key is null
          and video_unit is null
          and video_rmb_per_unit is null
          and (
            input_rmb_per_million is not null
            or output_rmb_per_million is not null
            or cached_rmb_per_million is not null
          )
        )
        or (
          cost_kind = 'image'
          and image_rmb_per_generation is not null
          and input_rmb_per_million is null
          and output_rmb_per_million is null
          and cached_rmb_per_million is null
          and video_variant_key is null
          and video_unit is null
          and video_rmb_per_unit is null
        )
        or (
          cost_kind = 'video'
          and video_variant_key is not null
          and video_variant_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$'
          and video_unit is not null
          and video_rmb_per_unit is not null
          and input_rmb_per_million is null
          and output_rmb_per_million is null
          and cached_rmb_per_million is null
          and image_rmb_per_generation is null
        )
      );
  end if;
end$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'model_cost_versions_model_id_fkey'
      and conrelid = 'public.model_cost_versions'::regclass
  ) then
    alter table public.model_cost_versions
      add constraint model_cost_versions_model_id_fkey
      foreign key (model_id) references public.models (id) on delete cascade;
  end if;
end$$;

create unique index if not exists upstream_purchase_batches_idempotency_idx
  on public.upstream_purchase_batches (created_by, idempotency_key);

create index if not exists upstream_purchase_batches_purchased_at_idx
  on public.upstream_purchase_batches (provider, purchased_at desc);

create unique index if not exists model_cost_versions_idempotency_idx
  on public.model_cost_versions (created_by, idempotency_key);

create index if not exists model_cost_versions_effective_idx
  on public.model_cost_versions (model_id, effective_from desc);

create index if not exists model_cost_versions_video_variant_effective_idx
  on public.model_cost_versions (model_id, video_variant_key, effective_from desc)
  where cost_kind = 'video';

comment on table public.upstream_purchase_batches is
  'Admin-entered GRSAI purchase batches. Unit economics only; not customer revenue.';

comment on column public.upstream_purchase_batches.voucher_ref is
  'Voucher reference number only. Do not store voucher body or secrets.';

comment on table public.model_cost_versions is
  'Effective-dated upstream model cost in RMB. Missing rows mean cost pending, not delisted.';

alter table public.upstream_purchase_batches enable row level security;
alter table public.model_cost_versions enable row level security;

revoke all on table public.upstream_purchase_batches from public, anon, authenticated;
revoke all on table public.model_cost_versions from public, anon, authenticated;
grant all on table public.upstream_purchase_batches to service_role;
grant all on table public.model_cost_versions to service_role;
