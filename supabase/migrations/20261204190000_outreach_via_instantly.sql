-- CJ, Dec 4 2026: first-touch cold outreach moves from hello@hirelinedancers.com to the warmed Instantly inboxes.
-- hello@ only finishes follow-ups inside threads it already started.

-- Planner leads handed to an Instantly campaign.
alter table public.outreach_leads drop constraint outreach_leads_status_check;
alter table public.outreach_leads add constraint outreach_leads_status_check check (status = any (array[
  'new','approved','processing','sent','followed_up','replied','bounced','unsubscribed','excluded',
  'form_pending','form_submitted','send_failed','uncertain','instantly']));
alter table public.outreach_leads add column instantly_campaign_id uuid;

alter table private.outreach_config add column first_touch_enabled boolean not null default true;
update private.outreach_config set first_touch_enabled = false, enabled = true where singleton;

create or replace function public.outreach_claim_batch(p_limit integer default 5)
returns table (lead_id bigint, kind text) language plpgsql security definer set search_path = '' as $$
declare cfg private.outreach_config; sent_today integer; room integer;
begin
  select * into cfg from private.outreach_config where singleton;
  if not cfg.enabled then return; end if;
  update public.outreach_leads set status = 'uncertain', locked_at = null,
    notes = trim(coalesce(notes, '') || ' Worker lease expired; check Gmail Sent before retrying.')
  where status = 'processing' and locked_at < now() - interval '10 minutes';
  select count(*) into sent_today from public.outreach_sends s
  where s.kind <> 'test' and s.status in ('sent', 'processing', 'uncertain')
    and s.created_at >= (date_trunc('day', now() at time zone cfg.send_timezone) at time zone cfg.send_timezone);
  room := greatest(0, least(cfg.daily_limit - sent_today, coalesce(p_limit, 5), 10));
  if room = 0 then return; end if;
  return query
  with picked as (
    select l.id, case when l.status = 'approved' then 'first_touch' else 'follow_up' end as k
    from public.outreach_leads l
    join public.outreach_markets m on m.service_market_slug = l.service_market_slug and m.sending_approved
    where l.email is not null and l.locked_at is null
      and not exists (select 1 from public.outreach_suppressions s where s.value = l.email or s.value = split_part(l.email, '@', 2))
      and (
        (l.status = 'approved' and cfg.first_touch_enabled
          and exists (select 1 from public.outreach_templates t where t.audience = l.audience and t.kind = 'first_touch' and t.active))
        or (l.status = 'sent' and l.replied_at is null and l.first_sent_at < now() - make_interval(days => cfg.followup_after_days)
            and exists (select 1 from public.outreach_templates t where t.audience = l.audience and t.kind = 'follow_up' and t.active))
      )
    order by (l.status = 'sent') desc, m.sending_queued_at nulls last, l.review_count desc nulls last, l.id
    for update of l skip locked
    limit room
  )
  update public.outreach_leads l set status = 'processing', locked_at = now()
  from picked where l.id = picked.id
  returning l.id, picked.k;
end $$;

-- Coverage gig emails: first touches wait in 'instantly_queue' and go out through an Instantly campaign.
alter table public.coverage_contacts drop constraint coverage_contacts_status_check;
alter table public.coverage_contacts add constraint coverage_contacts_status_check check (status in (
  'researching','pending','sending','sent','followed_up','replied','bounced','skipped','no_route',
  'ig_draft','ig_sent','failed','uncertain','instantly_queue','instantly_sent'));
alter table public.coverage_state add column first_touch_via text not null default 'instantly' check (first_touch_via in ('gmail','instantly'));

create function private.route_coverage_first_touch() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'pending' and new.first_sent_at is null
     and (select first_touch_via from public.coverage_state where singleton) = 'instantly' then
    new.status := 'instantly_queue';
  end if;
  return new;
end $$;
revoke all on function private.route_coverage_first_touch() from public, anon, authenticated;
create trigger route_coverage_first_touch before insert or update of status on public.coverage_contacts
  for each row execute function private.route_coverage_first_touch();

update public.coverage_contacts set status = 'instantly_queue' where status = 'pending' and first_sent_at is null;
update public.coverage_state set enabled = true where singleton;
