-- Coverage outreach: when someone asks us to find an instructor where none is listed,
-- email instructors near the event (people we already know first, then new ones we find),
-- follow up once, update the client, and route the request to the first instructor who joins nearby.
-- Known instructors (from CJ's instructor research). Lead data lives only in the database.
create table public.coverage_roster (
  group_id text primary key,
  names text[] not null default '{}',
  first_name text,
  business text,
  market text,
  city text,
  state text,
  email text,
  instagram text,
  website text,
  lat double precision,
  lng double precision,
  geocoded_at timestamptz,
  email_contacted boolean not null default false,
  ig_contacted boolean not null default false,
  ig_ok boolean not null default true,
  replied boolean not null default false,
  do_not_contact boolean not null default false,
  source text not null default 'tracker',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index coverage_roster_state_idx on public.coverage_roster (state);
create index coverage_roster_email_idx on public.coverage_roster (lower(email));

create table public.coverage_requests (
  id uuid primary key default gen_random_uuid(),
  matching_request_id uuid not null unique references public.matching_requests(id) on delete cascade,
  status text not null default 'new' check (status in ('new','outreach','covered','closed')),
  lat double precision,
  lng double precision,
  discovery_done_at timestamptz,
  summary_sent_at timestamptz,
  client_update_due_at timestamptz not null,
  client_update_sent_at timestamptz,
  routed_inquiry_id uuid references public.inquiries(id) on delete set null,
  routed_profile_id uuid references public.instructor_profiles(id) on delete set null,
  routed_at timestamptz,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.coverage_contacts (
  id bigserial primary key,
  request_id uuid not null references public.coverage_requests(id) on delete cascade,
  roster_group_id text references public.coverage_roster(group_id) on delete set null,
  kind text not null check (kind in ('prior','new')),
  channel text check (channel in ('email','instagram')),
  name text,
  greeting text,
  email text,
  instagram text,
  website text,
  city text,
  distance_miles numeric,
  status text not null default 'pending' check (status in (
    'researching','pending','sending','sent','followed_up','replied','bounced',
    'skipped','no_route','ig_draft','ig_sent','failed','uncertain')),
  gmail_thread_id text,
  first_message_id text,
  first_sent_at timestamptz,
  follow_up_sent_at timestamptz,
  replied_at timestamptz,
  reply_alerted_at timestamptz,
  note text,
  created_at timestamptz not null default now()
);
create unique index coverage_contacts_request_email_uidx on public.coverage_contacts (request_id, lower(email)) where email is not null;
create unique index coverage_contacts_request_ig_uidx on public.coverage_contacts (request_id, lower(instagram)) where instagram is not null;
create unique index coverage_contacts_request_site_uidx on public.coverage_contacts (request_id, lower(website)) where website is not null;
create index coverage_contacts_status_idx on public.coverage_contacts (status);

create table public.coverage_geocache (
  key text primary key,
  lat double precision,
  lng double precision,
  created_at timestamptz not null default now()
);

create table public.coverage_state (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default true,
  daily_limit integer not null default 40,
  last_digest_on date
);
insert into public.coverage_state default values;
alter table public.coverage_state enable row level security;
revoke all on public.coverage_state from anon, authenticated;
grant all on public.coverage_state to service_role;

alter table public.coverage_roster enable row level security;
alter table public.coverage_requests enable row level security;
alter table public.coverage_contacts enable row level security;
alter table public.coverage_geocache enable row level security;
revoke all on public.coverage_roster, public.coverage_requests, public.coverage_contacts, public.coverage_geocache from anon, authenticated;
grant select on public.coverage_requests, public.coverage_contacts to authenticated;
grant all on public.coverage_roster, public.coverage_requests, public.coverage_contacts, public.coverage_geocache to service_role;
grant usage, select on sequence public.coverage_contacts_id_seq to service_role;
create policy "admins read coverage requests" on public.coverage_requests for select to authenticated using (public.is_marketplace_admin());
create policy "admins read coverage contacts" on public.coverage_contacts for select to authenticated using (public.is_marketplace_admin());

-- Two business days after the request, in the event's time zone (weekends skipped).
create function private.coverage_business_days(p_from timestamptz, p_days integer) returns timestamptz
language plpgsql stable set search_path = '' as $$
declare d timestamptz := p_from; added integer := 0;
begin
  while added < p_days loop
    d := d + interval '1 day';
    if extract(isodow from d) < 6 then added := added + 1; end if;
  end loop;
  return d;
end $$;

create function private.enqueue_coverage_request() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.coverage_requests (matching_request_id, client_update_due_at)
  values (new.id, private.coverage_business_days(new.created_at, 2))
  on conflict (matching_request_id) do nothing;
  return new;
end $$;
revoke all on function private.enqueue_coverage_request() from public, anon, authenticated;
create trigger enqueue_coverage_request after insert on public.matching_requests
  for each row execute function private.enqueue_coverage_request();

-- Sender settings shared with planner outreach.
create function public.coverage_get_config() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('sender_email', c.sender_email, 'sender_name', c.sender_name,
    'notify_email', c.notify_email, 'send_timezone', c.send_timezone)
  from private.outreach_config c where c.singleton;
$$;
revoke all on function public.coverage_get_config() from public, anon, authenticated;
grant execute on function public.coverage_get_config() to service_role;

-- Turns an open request into a regular inquiry for one instructor, as if the client had
-- sent it from their account. The client agreed to have details shared with instructors,
-- so automatic sharing to the next instructor stays on.
create function public.coverage_route_request(p_request_id uuid, p_profile_id uuid, p_organizer_account_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare r public.matching_requests%rowtype; cov public.coverage_requests%rowtype; new_inquiry uuid;
begin
  select * into cov from public.coverage_requests where id = p_request_id for update;
  if cov.id is null then raise exception 'Coverage request not found'; end if;
  if cov.routed_inquiry_id is not null then return cov.routed_inquiry_id; end if;
  select * into r from public.matching_requests where id = cov.matching_request_id;
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_organizer_account_id, 'role', 'authenticated')::text, true);
  new_inquiry := public.submit_inquiry(
    p_profile_id, r.event_type, r.event_date, r.event_start_time, r.time_zone, r.venue_name,
    r.event_city, r.event_region, r.event_postal_code, r.guest_count, r.budget_range, r.music_requests,
    r.venue_has_speakers, r.venue_has_microphone, r.message, null, true);
  perform set_config('request.jwt.claims', '', true);
  update public.coverage_requests set status = 'covered', routed_inquiry_id = new_inquiry,
    routed_profile_id = p_profile_id, routed_at = now(), updated_at = now() where id = cov.id;
  update public.matching_requests set status = 'matched' where id = r.id;
  return new_inquiry;
end $$;
revoke all on function public.coverage_route_request(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.coverage_route_request(uuid, uuid, uuid) to service_role;

-- Molly's Baltimore request (Nov 28) is the first run; her update is due now.
insert into public.coverage_requests (matching_request_id, client_update_due_at)
select id, now() from public.matching_requests where id = 'c6c58fd7-02bb-482e-8371-f2c501d149d6'
on conflict do nothing;



