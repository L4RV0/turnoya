-- Filas ligadas al negocio que las crea (Supabase Auth)
alter table public.queues add column owner_id uuid references auth.users(id) on delete set null;
create index queues_owner_idx on public.queues(owner_id);

-- Crear fila: requiere sesión iniciada
create or replace function public.create_queue(p_name text)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_code text;
  v_id uuid;
  v_key uuid;
begin
  if auth.uid() is null then raise exception 'Inicia sesión para crear una fila'; end if;
  if coalesce(trim(p_name), '') = '' then raise exception 'Nombre requerido'; end if;
  loop
    select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '')
      into v_code from generate_series(1, 5);
    exit when not exists (select 1 from queues where code = v_code);
  end loop;
  insert into queues(code, name, owner_id) values (v_code, left(trim(p_name), 60), auth.uid()) returning id into v_id;
  insert into queue_secrets(queue_id) values (v_id) returning admin_key into v_key;
  return json_build_object('id', v_id, 'code', v_code, 'admin_key', v_key);
end $$;

-- El dueño recupera su clave de admin desde cualquier dispositivo
create or replace function public.get_admin_key(p_code text)
returns uuid language sql security definer set search_path = public as $$
  select s.admin_key from queues q join queue_secrets s on s.queue_id = q.id
   where q.code = upper(p_code) and q.owner_id = auth.uid() and auth.uid() is not null;
$$;

-- Mis filas con estadísticas
create or replace function public.my_queues()
returns table(code text, name text, current_number int, waiting bigint, served bigint, created_at timestamptz)
language sql security definer set search_path = public as $$
  select q.code, q.name, q.current_number,
    (select count(*) from tickets t where t.queue_id = q.id and t.status = 'waiting'),
    (select count(*) from tickets t where t.queue_id = q.id and t.status in ('serving','done')),
    q.created_at
  from queues q where q.owner_id = auth.uid() and auth.uid() is not null
  order by q.created_at desc;
$$;

revoke all on function public.create_queue, public.get_admin_key, public.my_queues from public, anon;
grant execute on function public.create_queue, public.get_admin_key, public.my_queues to authenticated;
