-- TurnoYa: filas virtuales con turnos en tiempo real

create table public.queues (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  name text not null,
  current_number int not null default 0,
  last_number int not null default 0,
  avg_seconds int not null default 120,
  created_at timestamptz not null default now()
);

create table public.queue_secrets (
  queue_id uuid primary key references public.queues(id) on delete cascade,
  admin_key uuid not null default gen_random_uuid()
);

create table public.tickets (
  id uuid primary key default gen_random_uuid(),
  queue_id uuid not null references public.queues(id) on delete cascade,
  number int not null,
  name text,
  status text not null default 'waiting' check (status in ('waiting','serving','done','skipped')),
  created_at timestamptz not null default now(),
  called_at timestamptz,
  unique (queue_id, number)
);

create index tickets_queue_idx on public.tickets(queue_id, number);

alter table public.queues enable row level security;
alter table public.queue_secrets enable row level security;
alter table public.tickets enable row level security;

-- Lectura pública (los códigos de fila son el acceso); escrituras solo vía funciones
create policy "queues readable" on public.queues for select using (true);
create policy "tickets readable" on public.tickets for select using (true);
-- queue_secrets: sin políticas => nadie la lee desde el cliente

-- Crear fila: devuelve código y clave de administrador
create or replace function public.create_queue(p_name text)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_code text;
  v_id uuid;
  v_key uuid;
begin
  if coalesce(trim(p_name), '') = '' then raise exception 'Nombre requerido'; end if;
  loop
    select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '')
      into v_code from generate_series(1, 5);
    exit when not exists (select 1 from queues where code = v_code);
  end loop;
  insert into queues(code, name) values (v_code, left(trim(p_name), 60)) returning id into v_id;
  insert into queue_secrets(queue_id) values (v_id) returning admin_key into v_key;
  return json_build_object('id', v_id, 'code', v_code, 'admin_key', v_key);
end $$;

-- Tomar turno (atómico)
create or replace function public.take_ticket(p_code text, p_name text default null)
returns public.tickets language plpgsql security definer set search_path = public as $$
declare
  v_q queues;
  v_t tickets;
begin
  update queues set last_number = last_number + 1
    where code = upper(p_code) returning * into v_q;
  if v_q.id is null then raise exception 'Fila no encontrada'; end if;
  insert into tickets(queue_id, number, name)
    values (v_q.id, v_q.last_number, nullif(left(trim(coalesce(p_name,'')), 40), ''))
    returning * into v_t;
  return v_t;
end $$;

-- Llamar al siguiente (requiere clave de admin)
create or replace function public.call_next(p_code text, p_key uuid)
returns public.queues language plpgsql security definer set search_path = public as $$
declare
  v_q queues;
  v_next tickets;
  v_prev_called timestamptz;
begin
  select q.* into v_q from queues q join queue_secrets s on s.queue_id = q.id
    where q.code = upper(p_code) and s.admin_key = p_key for update;
  if v_q.id is null then raise exception 'No autorizado'; end if;

  select called_at into v_prev_called from tickets
    where queue_id = v_q.id and status = 'serving' order by number desc limit 1;
  update tickets set status = 'done' where queue_id = v_q.id and status = 'serving';

  select * into v_next from tickets
    where queue_id = v_q.id and status = 'waiting' order by number limit 1;
  if v_next.id is null then return v_q; end if;

  update tickets set status = 'serving', called_at = now() where id = v_next.id;

  -- media móvil del tiempo de atención
  if v_prev_called is not null then
    v_q.avg_seconds := greatest(15, least(1800,
      round(v_q.avg_seconds * 0.7 + extract(epoch from (now() - v_prev_called)) * 0.3)::int));
  end if;

  update queues set current_number = v_next.number, avg_seconds = v_q.avg_seconds
    where id = v_q.id returning * into v_q;
  return v_q;
end $$;

-- Verificar clave de admin
create or replace function public.check_admin(p_code text, p_key uuid)
returns boolean language sql security definer set search_path = public as $$
  select exists (select 1 from queues q join queue_secrets s on s.queue_id = q.id
    where q.code = upper(p_code) and s.admin_key = p_key);
$$;

-- Saltar a un cliente (admin)
create or replace function public.skip_ticket(p_code text, p_key uuid, p_ticket uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.check_admin(p_code, p_key) then raise exception 'No autorizado'; end if;
  update tickets set status = 'skipped' where id = p_ticket and status = 'waiting';
end $$;

-- Cliente cancela su turno
create or replace function public.leave_queue(p_ticket uuid)
returns void language sql security definer set search_path = public as $$
  update tickets set status = 'skipped' where id = p_ticket and status = 'waiting';
$$;

revoke all on function public.create_queue, public.take_ticket, public.call_next,
  public.check_admin, public.skip_ticket, public.leave_queue from public;
grant execute on function public.create_queue, public.take_ticket, public.call_next,
  public.check_admin, public.skip_ticket, public.leave_queue to anon, authenticated;

-- Realtime
alter publication supabase_realtime add table public.queues, public.tickets;
