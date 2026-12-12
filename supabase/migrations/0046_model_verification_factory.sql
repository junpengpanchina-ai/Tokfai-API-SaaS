-- TOK-MODEL-VERIFICATION-FACTORY-01
-- Admission counters only. Does not alter chat, image, or video debit functions.
-- Not executed by this change.

create table if not exists public.model_verification_campaigns (
  model_id text primary key,
  successes integer not null default 0,
  attempts integer not null default 0,
  ledger_mismatches integer not null default 0,
  duplicate_charges integer not null default 0,
  unexpected_refunds integer not null default 0,
  negative_margin_orders integer not null default 0,
  backlog integer not null default 0,
  margin_rate numeric(8, 6),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'model_verification_nonnegative_chk') then
    alter table public.model_verification_campaigns
      add constraint model_verification_nonnegative_chk
      check (
        successes >= 0
        and attempts >= 0
        and ledger_mismatches >= 0
        and duplicate_charges >= 0
        and unexpected_refunds >= 0
        and negative_margin_orders >= 0
        and backlog >= 0
      );
  end if;
end$$;

alter table public.model_verification_campaigns enable row level security;
revoke all on table public.model_verification_campaigns from public, anon, authenticated;
grant all on table public.model_verification_campaigns to service_role;

comment on table public.model_verification_campaigns is
  'Opt-in counters for a newly imported model that is not yet public. Calls are cumulative attempts. Existing sold Chat and Image models stay on their current publish path.';
