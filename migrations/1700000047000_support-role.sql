-- Up Migration
-- Rol `support`: mismos permisos que admin, pero su sesión no imprime. ADITIVA.
alter table dashboard_users drop constraint if exists dashboard_users_role_check;
alter table dashboard_users add constraint dashboard_users_role_check
  check (role in ('admin','kitchen','cashier','delivery','support'));

-- Down Migration
delete from dashboard_users where role = 'support';
alter table dashboard_users drop constraint if exists dashboard_users_role_check;
alter table dashboard_users add constraint dashboard_users_role_check
  check (role in ('admin','kitchen','cashier','delivery'));
