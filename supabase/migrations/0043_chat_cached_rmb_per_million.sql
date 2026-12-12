-- Optional cached-input price for chat. Unit is RMB per 1,000,000 tokens.
-- Not applied by this change set. The API falls back to 0 when the column
-- is absent so existing databases keep charging input and output.

alter table public.model_pricing
  add column if not exists cached_input_rmb_per_million_tokens numeric(16, 6) not null default 0;
