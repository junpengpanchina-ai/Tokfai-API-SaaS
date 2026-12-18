-- =============================================================================
-- TOK-VIDEO-VARIANT-COST-FIX-01
-- Optional resolution key on model cost versions.
-- Video lookup is an exact model + variant_key + video_unit match.
-- A missing resolution cost stays missing. Another resolution is not a substitute.
-- Chat and image rows keep variant_key null. This file does not rewrite them
-- and does not change credit settlement.
-- One transaction: any error rolls back the column, trigger, and functions together.
-- =============================================================================

begin;

alter table public.model_cost_versions
  add column if not exists variant_key text;

comment on column public.model_cost_versions.variant_key is
  'Video resolution key. Null for chat, image, and legacy video rows. Lookup never borrows another resolution.';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'model_cost_versions_variant_key_chk'
      and conrelid = 'public.model_cost_versions'::regclass
  ) then
    alter table public.model_cost_versions
      add constraint model_cost_versions_variant_key_chk
      check (
        variant_key is null
        or (
          cost_kind = 'video'
          and variant_key in ('480p', '768p', '1080p')
        )
      );
  end if;
end$$;

create index if not exists model_cost_versions_variant_effective_idx
  on public.model_cost_versions (model_id, variant_key, video_unit, effective_from desc);

drop trigger if exists video_variant_enforce_profit on public.video_model_variants;

drop function if exists public.video_variant_profit_block(text, text, numeric);
drop function if exists public.video_variant_profit_block(text, text, numeric, text);

create function public.video_variant_profit_block(
  p_model_id text,
  p_sale_unit text,
  p_sale_points numeric,
  p_variant_key text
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
  if p_variant_key is null or btrim(p_variant_key) = '' then
    return 'missing_variant_cost';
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
  where cost_kind = 'video'
    and model_id = p_model_id
    and variant_key = p_variant_key
    and video_unit = p_sale_unit
    and effective_from <= now()
    and video_rmb_per_unit > 0
  order by effective_from desc
  limit 1;
  if v_cost is null then
    return 'missing_variant_cost';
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

revoke all on function public.video_variant_profit_block(text, text, numeric, text) from public, anon, authenticated;
grant execute on function public.video_variant_profit_block(text, text, numeric, text) to service_role;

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
    v_block := public.video_variant_profit_block(
      new.model_id,
      new.sale_unit,
      new.sale_points_per_unit,
      new.variant_key
    );
    if v_block is not null then
      raise exception '%', v_block using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;

create trigger video_variant_enforce_profit
  before insert or update on public.video_model_variants
  for each row
  execute function public.video_variant_enforce_profit();

revoke all on function public.video_variant_enforce_profit() from public, anon, authenticated;

commit;
