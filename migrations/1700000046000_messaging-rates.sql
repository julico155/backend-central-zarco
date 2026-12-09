-- Up Migration
-- Precio por mensaje de Meta que se cambia desde el POS (sin tocar código ni
-- variables del servidor). ADITIVA: una tabla nueva.
--
-- Una fila por mes desde el que rige un precio. Un mes usa la fila más reciente
-- que no sea posterior a él, así subir el precio no reescribe lo ya cobrado.
create table if not exists messaging_rates (
  effective_month text primary key check (effective_month ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
  rate_usd        numeric(10, 6) not null check (rate_usd > 0),
  usd_to_bob      numeric(10, 4) check (usd_to_bob > 0),
  updated_by      text not null,
  updated_at      timestamptz not null default now()
);

alter table messaging_rates enable row level security;
drop policy if exists backend_full_access on messaging_rates;
create policy backend_full_access on messaging_rates
  for all to current_user using (true) with check (true);

-- Down Migration
drop table if exists messaging_rates;
