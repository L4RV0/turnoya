-- Permitir lectura pública (filtrada por RLS) a la Data API
grant usage on schema public to anon, authenticated;
grant select on public.queues, public.tickets to anon, authenticated;
