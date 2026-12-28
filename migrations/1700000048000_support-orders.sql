-- Up Migration
-- Pedidos que carga soporte desde el panel de reparto: el cliente no vio pantalla, asi que sus avisos
-- de cobro tienen que salir por WhatsApp aunque el menu web normalmente los silencie.
alter table orders add column loaded_by_support boolean not null default false;

-- Down Migration
alter table orders drop column loaded_by_support;
