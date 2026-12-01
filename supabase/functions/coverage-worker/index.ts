// Coverage outreach worker (pg_cron, every 10 minutes).
// A find-me-an-instructor request in an area with no listed instructor:
//  1. emails instructors we already know near the event, then new ones we find,
//  2. follows up once after 3 days, updates the client after 2 business days,
//  3. hands the request to the first instructor who joins nearby (normal inquiry, first dibs),
//  4. emails CJ at each step so he can see what is happening.
import { withSupabase } from "npm:@supabase/server@^1";
import { supabaseServerOptions } from "../_shared/hld-supabase-admin.ts";
import {
  crawlPlannerSite,
  domainAcceptsMail,
  GmailError,
  gmailConfigured,
  gmailMessageIdHeader,
  gmailSend,
  gmailLastReply,
  gmailThreadState,
  milesBetween,
  searchBusinessEmail,
  serperMaps,
  websiteHost,
} from "../_shared/hld-outreach.ts";
import {
  clientUpdate,
  followUpEmail,
  gigSubject,
  greetingFor,
  instagramMessage,
  institutionalEmail,
  joinLink,
  newEmail,
  priorEmail,
  type RequestDetails,
  cleanBusiness,
} from "../_shared/hld-coverage.ts";

// deno-lint-ignore no-explicit-any
type Db = any;
type Config = { sender_email: string; sender_name: string; notify_email: string | null; send_timezone: string };
type Coverage = {
  id: string; matching_request_id: string; status: string; lat: number | null; lng: number | null;
  discovery_done_at: string | null; summary_sent_at: string | null; client_update_due_at: string;
  client_update_sent_at: string | null; created_at: string;
};
type Contact = {
  id: number; request_id: string; roster_group_id: string | null; kind: "prior" | "new"; channel: string | null;
  name: string | null; greeting: string | null; email: string | null; instagram: string | null; website: string | null;
  city: string | null; status: string; gmail_thread_id: string | null; first_message_id: string | null;
  first_sent_at: string | null; reply_alerted_at: string | null;
  reply_message_id: string | null; draft_reply: string | null;
};

const RADIUS_MILES = 45;
const MAX_CONTACTS = 25;
const FOLLOW_UP_DAYS = 3;
const SEND_HOURS = [9, 20];
const DISCOVERY_QUERIES = ["line dance instructor", "line dancing classes", "line dance lessons"];
const RESEARCH_BATCH = 4;
const SEND_BATCH = 8;

// Anchor cities for the research markets, used when an instructor has no city on file.
const MARKET_ANCHORS: Record<string, string> = {
  "San Francisco Bay Area": "San Francisco, CA", "Los Angeles–Orange County": "Los Angeles, CA", "Atlanta": "Atlanta, GA",
  "NYC North NJ and Long Island": "New York, NY", "NYC metro": "New York, NY", "Houston": "Houston, TX",
  "Philadelphia and South Jersey": "Philadelphia, PA", "Nashville": "Nashville, TN", "Dallas–Fort Worth": "Dallas, TX",
  "Dallas": "Dallas, TX", "San Diego County": "San Diego, CA", "Washington DC": "Washington, DC",
  "Phoenix–Mesa–Scottsdale": "Phoenix, AZ", "Phoenix/Scottsdale": "Phoenix, AZ", "Chicago": "Chicago, IL",
  "The Villages": "The Villages, FL", "Hampton Roads": "Norfolk, VA", "Detroit": "Detroit, MI", "Charlotte": "Charlotte, NC",
  "Boston": "Boston, MA", "Baltimore": "Baltimore, MD", "Denver–Aurora": "Denver, CO", "South Florida": "Miami, FL",
  "Tampa Bay": "Tampa, FL", "Sacramento": "Sacramento, CA", "Raleigh–Durham": "Raleigh, NC", "Austin": "Austin, TX",
  "Portland OR–Vancouver WA": "Portland, OR", "Las Vegas": "Las Vegas, NV", "Orlando": "Orlando, FL",
  "Ventura County": "Ventura, CA", "Inland Empire": "Riverside, CA",
};

function localNow(tz: string): { hour: number; date: string } {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hour: "numeric", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date());
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return { hour: Number(g("hour")) % 24, date: `${g("year")}-${g("month")}-${g("day")}` };
}

async function geocode(db: Db, key: string): Promise<{ lat: number; lng: number } | null> {
  const k = key.trim().toLowerCase();
  if (!k) return null;
  const { data: hit } = await db.from("coverage_geocache").select("lat, lng").eq("key", k).maybeSingle();
  if (hit) return hit.lat === null ? null : { lat: hit.lat, lng: hit.lng };
  let point: { lat: number; lng: number } | null = null;
  try {
    const { places, ll } = await serperMaps(key, "", 1, null);
    const m = ll?.match(/@(-?[\d.]+),(-?[\d.]+)/);
    if (places[0]?.latitude && places[0]?.longitude) point = { lat: places[0].latitude, lng: places[0].longitude };
    else if (m) point = { lat: Number(m[1]), lng: Number(m[2]) };
  } catch {
    return null; // Not cached, so it is retried next run.
  }
  await db.from("coverage_geocache").upsert({ key: k, lat: point?.lat ?? null, lng: point?.lng ?? null });
  return point;
}

async function details(db: Db, c: Coverage): Promise<RequestDetails & { contact_email: string; id: string }> {
  const { data } = await db.from("matching_requests").select("*").eq("id", c.matching_request_id).single();
  return data;
}

async function blockedEmails(db: Db, emails: string[]): Promise<Set<string>> {
  const list = [...new Set(emails.map((e) => e.toLowerCase()))];
  if (!list.length) return new Set();
  const [{ data: supp }, { data: accts }] = await Promise.all([
    db.from("outreach_suppressions").select("value").in("value", list),
    db.from("accounts").select("email").in("email", list),
  ]);
  return new Set([...(supp ?? []).map((s: { value: string }) => s.value.toLowerCase()), ...(accts ?? []).map((a: { email: string }) => a.email.toLowerCase())]);
}

// ---------- 1. Start: known instructors near the event ----------
async function startStep(db: Db, log: string[]) {
  const { data: rows } = await db.from("coverage_requests").select("*").eq("status", "new").limit(2);
  for (const c of (rows ?? []) as Coverage[]) {
    const r = await details(db, c);
    const point = await geocode(db, `${r.event_postal_code ?? ""} ${r.event_city}, ${r.event_region}`) ??
      await geocode(db, `${r.event_city}, ${r.event_region}`);
    if (!point) { log.push(`start ${c.id}: no location`); continue; }

    // Place instructors in this state (and research markets anchored nearby) on the map.
    const { data: roster } = await db.from("coverage_roster").select("*").eq("do_not_contact", false).limit(5000);
    const near: { row: Record<string, unknown>; miles: number }[] = [];
    let geocodes = 0;
    for (const row of roster ?? []) {
      let lat = row.lat as number | null, lng = row.lng as number | null;
      if (lat === null && !row.geocoded_at) {
        const anchor = row.city && row.state ? `${String(row.city).split("/")[0].trim()}, ${row.state}` : MARKET_ANCHORS[row.market as string];
        if (!anchor) continue;
        if (row.state === null && !MARKET_ANCHORS[row.market as string]) continue;
        if (geocodes >= 400) continue; // Finished on the next run.
        geocodes++;
        const p = await geocode(db, anchor);
        lat = p?.lat ?? null; lng = p?.lng ?? null;
        await db.from("coverage_roster").update({ lat, lng, geocoded_at: new Date().toISOString() }).eq("group_id", row.group_id);
      }
      if (lat === null || lng === null) continue;
      const miles = milesBetween(point.lat, point.lng, lat, lng);
      if (miles <= RADIUS_MILES) near.push({ row, miles });
    }
    if (geocodes >= 400) { log.push(`start ${c.id}: placing instructors, continuing next run`); continue; }

    const blocked = await blockedEmails(db, near.map((n) => n.row.email as string).filter(Boolean));
    const contacts = near.sort((a, b) => a.miles - b.miles).map(({ row, miles }) => {
      const email = (row.email as string | null)?.toLowerCase() ?? null;
      const prior = !!(row.email_contacted || row.ig_contacted || row.replied);
      const base = {
        request_id: c.id, roster_group_id: row.group_id, kind: prior ? "prior" : "new",
        name: (row.names as string[])[0] ?? row.business, greeting: greetingFor(row.names as string[], row.first_name as string | null, row.business as string | null),
        city: row.city, distance_miles: Math.round(miles), website: null as string | null,
      };
      if (email && !blocked.has(email) && !institutionalEmail(email)) return { ...base, channel: "email", email, status: "pending" };
      if (row.instagram && row.ig_ok) return { ...base, channel: "instagram", instagram: row.instagram, status: "ig_draft" };
      if (row.website && websiteHost(row.website as string)) return { ...base, website: row.website, status: "researching" };
      return { ...base, status: "no_route", note: email ? "email blocked or institutional" : "no contact route" };
    });
    for (const ct of contacts) await db.from("coverage_contacts").insert(ct);
    await db.from("coverage_requests").update({ status: "outreach", lat: point.lat, lng: point.lng, updated_at: new Date().toISOString() }).eq("id", c.id);
    log.push(`start ${c.id}: ${contacts.length} known instructors nearby`);
  }
}

// ---------- 2. Find new instructors ----------
async function discoverStep(db: Db, log: string[]) {
  const { data: rows } = await db.from("coverage_requests").select("*").eq("status", "outreach").is("discovery_done_at", null).limit(1);
  for (const c of (rows ?? []) as Coverage[]) {
    const r = await details(db, c);
    const { data: existing } = await db.from("coverage_contacts").select("website, email, name").eq("request_id", c.id);
    const hosts = new Set((existing ?? []).map((e: Contact) => websiteHost(e.website)).filter(Boolean));
    const names = new Set((existing ?? []).map((e: Contact) => (e.name ?? "").toLowerCase()));
    let added = 0;
    for (const q of DISCOVERY_QUERIES) {
      let places: Awaited<ReturnType<typeof serperMaps>>["places"] = [];
      try { places = (await serperMaps(q, `${r.event_city}, ${r.event_region}`, 1)).places; } catch (e) { log.push(`discover: ${(e as Error).message}`); }
      for (const p of places) {
        if ((existing?.length ?? 0) + added >= MAX_CONTACTS + 10) break;
        if (!/danc/i.test(`${p.title} ${p.type ?? ""}`)) continue;
        if (p.latitude && p.longitude && c.lat !== null && c.lng !== null && milesBetween(c.lat, c.lng, p.latitude, p.longitude) > RADIUS_MILES) continue;
        const host = websiteHost(p.website);
        const name = cleanBusiness(p.title);
        if (!host || hosts.has(host) || names.has(name.toLowerCase())) continue;
        hosts.add(host); names.add(name.toLowerCase());
        const { error } = await db.from("coverage_contacts").insert({
          request_id: c.id, kind: "new", name, greeting: name, website: p.website, city: r.event_city,
          distance_miles: p.latitude && c.lat !== null ? Math.round(milesBetween(c.lat, c.lng!, p.latitude, p.longitude!)) : null,
          status: "researching",
        });
        if (!error) added++;
      }
    }
    await db.from("coverage_requests").update({ discovery_done_at: new Date().toISOString() }).eq("id", c.id);
    log.push(`discover ${c.id}: ${added} new studios/instructors to research`);
  }
}

// ---------- 3. Find an email for each website ----------
async function researchStep(db: Db, log: string[]) {
  const { data: rows } = await db.from("coverage_contacts").select("*").eq("status", "researching").order("id").limit(RESEARCH_BATCH);
  for (const ct of (rows ?? []) as Contact[]) {
    const { data: m } = await db.from("coverage_requests").select("matching_request_id").eq("id", ct.request_id).single();
    const { data: r } = await db.from("matching_requests").select("event_city, event_region").eq("id", m.matching_request_id).single();
    let email: string | null = null, first: string | null = null;
    try {
      const crawl = await crawlPlannerSite(ct.website!);
      email = crawl.email; first = crawl.firstName;
      if (!email) email = await searchBusinessEmail(ct.name ?? "", r.event_city, r.event_region, ct.website);
    } catch (e) { log.push(`research ${ct.id}: ${(e as Error).message}`); }
    email = email?.toLowerCase() ?? null;
    let status = "no_route", note: string | null = "no email found";
    if (email) {
      const blocked = await blockedEmails(db, [email]);
      const { data: dup } = await db.from("coverage_contacts").select("id").eq("request_id", ct.request_id).ilike("email", email).limit(1);
      if (blocked.has(email)) note = "already on the platform or suppressed";
      else if (dup?.length) note = "duplicate email";
      else if (institutionalEmail(email)) note = "institutional inbox";
      else if (!(await domainAcceptsMail(email))) note = "email domain does not accept mail";
      else { status = "pending"; note = null; }
    }
    await db.from("coverage_contacts").update({
      status, note, channel: status === "pending" ? "email" : null, email: status === "pending" ? email : null,
      greeting: ct.roster_group_id ? ct.greeting : (first ?? ct.greeting),
    }).eq("id", ct.id);
  }
  if (rows?.length) log.push(`researched ${rows.length}`);
}

// ---------- 4. Send first touches and follow-ups ----------
async function sendStep(db: Db, cfg: Config, log: string[]) {
  const { data: state } = await db.from("coverage_state").select("*").single();
  if (!state?.enabled) return;
  const { hour, date } = localNow(cfg.send_timezone);
  if (hour < SEND_HOURS[0] || hour >= SEND_HOURS[1]) return;
  const dayStart = new Date(Date.now() - 86400_000);
  const { count: sentToday } = await db.from("coverage_contacts").select("id", { count: "exact", head: true })
    .or(`first_sent_at.gte.${dayStart.toISOString()},follow_up_sent_at.gte.${dayStart.toISOString()}`);
  let budget = Math.min(SEND_BATCH, state.daily_limit - (sentToday ?? 0));
  if (budget <= 0) return;

  const { data: open } = await db.from("coverage_requests").select("*").eq("status", "outreach");
  for (const c of (open ?? []) as Coverage[]) {
    if (budget <= 0) break;
    const r = await details(db, c);
    if (r.event_date < date) {
      await db.from("coverage_requests").update({ status: "closed", note: "event date passed" }).eq("id", c.id);
      continue;
    }
    const link = joinLink(c.id);
    const subject = gigSubject(r);

    // First touches: people we already know first, closest first.
    const { count: touched } = await db.from("coverage_contacts").select("id", { count: "exact", head: true })
      .eq("request_id", c.id).not("first_sent_at", "is", null);
    const room = MAX_CONTACTS - (touched ?? 0);
    const { data: pending } = await db.from("coverage_contacts").select("*").eq("request_id", c.id).eq("status", "pending")
      .order("kind", { ascending: false }).order("distance_miles", { ascending: true, nullsFirst: false }).limit(Math.max(0, Math.min(budget, room)));
    for (const ct of (pending ?? []) as Contact[]) {
      const { data: claimed } = await db.from("coverage_contacts").update({ status: "sending" }).eq("id", ct.id).eq("status", "pending").select("id");
      if (!claimed?.length) continue;
      const body = ct.kind === "prior" ? priorEmail(r, ct.greeting ?? "there", link) : newEmail(r, ct.greeting ?? "there", link);
      try {
        const sent = await gmailSend({ fromEmail: cfg.sender_email, fromName: cfg.sender_name, to: ct.email!, subject, body });
        await db.from("coverage_contacts").update({ status: "sent", first_sent_at: new Date().toISOString(), gmail_thread_id: sent.threadId, first_message_id: sent.id }).eq("id", ct.id);
        budget--;
        log.push(`sent ${ct.kind} ${ct.id}`);
      } catch (e) {
        const err = e instanceof GmailError ? e : new GmailError(String(e), false, true);
        await db.from("coverage_contacts").update({ status: err.mayHaveSent ? "uncertain" : "failed", note: err.message.slice(0, 300) }).eq("id", ct.id);
        log.push(`send error ${ct.id}: ${err.message}`);
        if (/sign-in failed/.test(err.message)) return;
      }
      await new Promise((res) => setTimeout(res, 3000));
    }

    // One follow-up, 3 days later, in the same thread.
    if (budget <= 0) break;
    const due = new Date(Date.now() - FOLLOW_UP_DAYS * 86400_000).toISOString();
    const { data: follow } = await db.from("coverage_contacts").select("*").eq("request_id", c.id).eq("status", "sent")
      .lt("first_sent_at", due).limit(budget);
    for (const ct of (follow ?? []) as Contact[]) {
      const { data: claimed } = await db.from("coverage_contacts").update({ status: "sending" }).eq("id", ct.id).eq("status", "sent").select("id");
      if (!claimed?.length) continue;
      try {
        const inReplyTo = ct.first_message_id ? await gmailMessageIdHeader(ct.first_message_id) : null;
        await gmailSend({ fromEmail: cfg.sender_email, fromName: cfg.sender_name, to: ct.email!, subject: `Re: ${subject}`,
          body: followUpEmail(r, ct.greeting ?? "there", link), threadId: ct.gmail_thread_id, inReplyTo });
        await db.from("coverage_contacts").update({ status: "followed_up", follow_up_sent_at: new Date().toISOString() }).eq("id", ct.id);
        budget--;
        log.push(`follow-up ${ct.id}`);
      } catch (e) {
        const err = e instanceof GmailError ? e : new GmailError(String(e), false, true);
        await db.from("coverage_contacts").update({ status: err.mayHaveSent ? "uncertain" : "sent", note: `follow-up: ${err.message.slice(0, 280)}` }).eq("id", ct.id);
      }
      await new Promise((res) => setTimeout(res, 3000));
    }
  }
}

// ---------- 5. Replies and bounces ----------
async function replyStep(db: Db, cfg: Config, log: string[]) {
  const { data: rows } = await db.from("coverage_contacts").select("*").in("status", ["sent", "followed_up"]).not("gmail_thread_id", "is", null)
    .gte("first_sent_at", new Date(Date.now() - 30 * 86400_000).toISOString()).limit(100);
  for (const ct of (rows ?? []) as Contact[]) {
    const state = await gmailThreadState(ct.gmail_thread_id!, cfg.sender_email).catch(() => "none");
    if (state === "replied") {
      const reply = await gmailLastReply(ct.gmail_thread_id!, cfg.sender_email).catch(() => null);
      await db.from("coverage_contacts").update({ status: "replied", replied_at: new Date().toISOString(),
        reply_from: reply?.from ?? null, reply_text: reply?.text ?? null, reply_message_id: reply?.messageIdHeader ?? null }).eq("id", ct.id);
      if (ct.roster_group_id) await db.from("coverage_roster").update({ replied: true }).eq("group_id", ct.roster_group_id);
      if (cfg.notify_email) {
        const { data: m } = await db.from("coverage_requests").select("matching_request_id").eq("id", ct.request_id).single();
        const { data: r } = await db.from("matching_requests").select("event_city, event_region, event_date").eq("id", m.matching_request_id).single();
        await gmailSend({ fromEmail: cfg.sender_email, fromName: "Hire Line Dancers Outreach", to: cfg.notify_email,
          subject: `Coverage: ${ct.name ?? ct.email} replied about ${r.event_city}`,
          body: `${ct.name ?? ""} (${ct.email}) replied to the ${r.event_city}, ${r.event_region} gig email (event ${r.event_date}):\n\n${reply?.text ?? "(open the thread in " + cfg.sender_email + ")"}\n\nA draft response will be sent to you in Claude for approval; nothing goes out without your OK.` });
        await db.from("coverage_contacts").update({ reply_alerted_at: new Date().toISOString() }).eq("id", ct.id);
      }
      log.push(`reply ${ct.id}`);
    } else if (state === "bounced") {
      await db.from("coverage_contacts").update({ status: "bounced" }).eq("id", ct.id);
      await db.from("outreach_suppressions").upsert({ value: ct.email!.toLowerCase(), reason: "bounced" });
      log.push(`bounce ${ct.id}`);
    }
  }
}

// After we answer, keep watching the thread for their next message.
async function followOnRepliesStep(db: Db, cfg: Config, log: string[]) {
  const { data: rows } = await db.from("coverage_contacts").select("*").eq("status", "replied").not("reply_sent_at", "is", null).limit(50);
  for (const ct of (rows ?? []) as Contact[]) {
    const reply = await gmailLastReply(ct.gmail_thread_id!, cfg.sender_email).catch(() => null);
    if (!reply || !reply.messageIdHeader || reply.messageIdHeader === ct.reply_message_id) continue;
    await db.from("coverage_contacts").update({ reply_from: reply.from, reply_text: reply.text, reply_message_id: reply.messageIdHeader,
      replied_at: new Date().toISOString(), draft_reply: null, reply_approved_at: null, reply_sent_at: null }).eq("id", ct.id);
    if (cfg.notify_email) {
      await gmailSend({ fromEmail: cfg.sender_email, fromName: "Hire Line Dancers Outreach", to: cfg.notify_email,
        subject: `Coverage: ${ct.name ?? ct.email} wrote back again`,
        body: `${ct.name ?? ""} (${ct.email}):\n\n${reply.text}\n\nA draft response will be sent to you in Claude for approval.` });
    }
    log.push(`follow-on reply ${ct.id}`);
  }
}

// Answers CJ approved in Claude go out in the same thread.
async function approvedRepliesStep(db: Db, cfg: Config, log: string[]) {
  const { data: rows } = await db.from("coverage_contacts").select("*").not("reply_approved_at", "is", null).is("reply_sent_at", null).not("draft_reply", "is", null).limit(10);
  for (const ct of (rows ?? []) as Contact[]) {
    const { data: claimed } = await db.from("coverage_contacts").update({ reply_sent_at: new Date().toISOString() }).eq("id", ct.id).is("reply_sent_at", null).select("id");
    if (!claimed?.length) continue;
    const { data: m } = await db.from("coverage_requests").select("matching_request_id").eq("id", ct.request_id).single();
    const r = await details(db, { matching_request_id: m.matching_request_id } as Coverage);
    try {
      await gmailSend({ fromEmail: cfg.sender_email, fromName: cfg.sender_name, to: ct.email!, subject: `Re: ${gigSubject(r)}`,
        body: ct.draft_reply!, threadId: ct.gmail_thread_id, inReplyTo: ct.reply_message_id });
      log.push(`approved reply ${ct.id}`);
    } catch (e) {
      log.push(`approved reply error ${ct.id}: ${(e as Error).message}`);
      if (!(e instanceof GmailError && e.mayHaveSent)) await db.from("coverage_contacts").update({ reply_sent_at: null }).eq("id", ct.id);
    }
  }
}

// ---------- 6. Client update after 2 business days ----------
async function clientStep(db: Db, cfg: Config, log: string[]) {
  const { hour } = localNow(cfg.send_timezone);
  if (hour < SEND_HOURS[0] || hour >= SEND_HOURS[1]) return;
  const { data: rows } = await db.from("coverage_requests").select("*").eq("status", "outreach").is("client_update_sent_at", null)
    .lte("client_update_due_at", new Date().toISOString());
  for (const c of (rows ?? []) as Coverage[]) {
    const { count } = await db.from("coverage_contacts").select("id", { count: "exact", head: true })
      .eq("request_id", c.id).not("first_sent_at", "is", null);
    if (!count) continue; // Only after we have actually reached out.
    const r = await details(db, c);
    const { data: claimed } = await db.from("coverage_requests").update({ client_update_sent_at: new Date().toISOString() })
      .eq("id", c.id).is("client_update_sent_at", null).select("id");
    if (!claimed?.length) continue;
    const msg = clientUpdate(r);
    try {
      await gmailSend({ fromEmail: cfg.sender_email, fromName: cfg.sender_name, to: r.contact_email, subject: msg.subject, body: msg.body });
      log.push(`client update ${c.id}`);
    } catch (e) {
      log.push(`client update error ${c.id}: ${(e as Error).message}`);
      if (!(e instanceof GmailError && e.mayHaveSent)) await db.from("coverage_requests").update({ client_update_sent_at: null }).eq("id", c.id);
    }
  }
}

// ---------- 7. Someone joined nearby: hand them the request ----------
async function routeStep(db: Db, cfg: Config, log: string[]) {
  const { data: open } = await db.from("coverage_requests").select("*").eq("status", "outreach").not("lat", "is", null);
  if (!open?.length) return;
  const since = (open as Coverage[]).map((c) => c.created_at).sort()[0];
  const { data: profiles } = await db.from("instructor_profiles")
    .select("id, account_id, display_name, city, region, travel_radius_miles, max_group_size, published_at, headline, slug")
    .eq("status", "published").gte("published_at", since);
  for (const c of open as Coverage[]) {
    const r = await details(db, c);
    for (const p of profiles ?? []) {
      if (p.published_at < c.created_at || /test profile/i.test(p.headline ?? "")) continue;
      if (r.guest_count && p.max_group_size && r.guest_count > p.max_group_size) continue;
      const point = p.city && p.region ? await geocode(db, `${p.city}, ${p.region}`) : null;
      if (!point) continue;
      const miles = milesBetween(c.lat!, c.lng!, point.lat, point.lng);
      if (miles > Math.max(p.travel_radius_miles ?? 0, 40)) continue;

      const organizer = await organizerAccount(db, r.contact_email, r.contact_name);
      if (!organizer) { log.push(`route ${c.id}: no organizer account`); break; }
      const { data: inquiryId, error } = await db.rpc("coverage_route_request", { p_request_id: c.id, p_profile_id: p.id, p_organizer_account_id: organizer });
      if (error) { log.push(`route ${c.id}: ${error.message}`); break; }
      log.push(`routed ${c.id} to ${p.id}`);
      if (cfg.notify_email) {
        await gmailSend({ fromEmail: cfg.sender_email, fromName: "Hire Line Dancers Outreach", to: cfg.notify_email,
          subject: `Coverage: ${p.display_name} joined near ${r.event_city} and got the request`,
          body: `${p.display_name} (${p.city}, ${p.region}, about ${Math.round(miles)} miles away) published a profile, so ${r.contact_name}'s ${r.event_city}, ${r.event_region} request (event ${r.event_date}) is now an inquiry in their inbox. They have first dibs for 48 hours, then it is shared with other matching instructors.\n\nInquiry ID: ${inquiryId}\nOutreach for this request has stopped.` });
      }
      break;
    }
  }
}

async function organizerAccount(db: Db, email: string, name: string): Promise<string | null> {
  const clean = email.trim().toLowerCase();
  const { data: existing } = await db.from("accounts").select("id, role").ilike("email", clean).maybeSingle();
  let id: string | null = existing?.id ?? null;
  if (!id) {
    const { data, error } = await db.auth.admin.createUser({ email: clean, email_confirm: true, user_metadata: { full_name: name } });
    if (error || !data?.user) return null;
    id = data.user.id;
  }
  if (!existing?.role || existing.role === "organizer") {
    await db.from("accounts").update({ role: "organizer", full_name: name }).eq("id", id).is("full_name", null);
    await db.from("accounts").update({ role: "organizer" }).eq("id", id);
  }
  return id;
}

// ---------- 8. Emails to CJ: one summary per request, plus a daily digest ----------
async function summaryStep(db: Db, cfg: Config, log: string[]) {
  if (!cfg.notify_email) return;
  const { data: rows } = await db.from("coverage_requests").select("*").eq("status", "outreach").is("summary_sent_at", null).not("discovery_done_at", "is", null);
  for (const c of (rows ?? []) as Coverage[]) {
    const { data: contacts } = await db.from("coverage_contacts").select("*").eq("request_id", c.id);
    const list = (contacts ?? []) as Contact[];
    const touched = list.filter((x) => x.first_sent_at).length;
    if (list.some((x) => x.status === "researching" || x.status === "sending")) continue;
    if (touched < MAX_CONTACTS && list.some((x) => x.status === "pending")) continue;
    const r = await details(db, c);
    const link = joinLink(c.id);
    const sent = list.filter((x) => x.first_sent_at);
    const ig = list.filter((x) => x.status === "ig_draft");
    const none = list.filter((x) => x.status === "no_route");
    const line = (x: Contact) => `- ${x.name ?? ""}${x.email ? ` <${x.email}>` : ""}${x.instagram ? ` @${x.instagram}` : ""}${x.kind === "prior" ? " (contacted before)" : ""}`;
    const body = [
      `${r.contact_name} asked us to find an instructor in ${r.event_city}, ${r.event_region} for ${r.event_date}. Nobody on the platform covers it, so outreach started.`,
      "", `Gig emails sent (${sent.length}):`, ...sent.map(line),
      "", `Instagram only, waiting for your approval in Claude (${ig.length}):`, ...ig.map(line),
      ...(ig.length ? ["", "Draft message:", instagramMessage(r, "[Name]", link)] : []),
      "", `No way to reach them (${none.length}).`,
      "", `Follow-ups go out after ${FOLLOW_UP_DAYS} days if they haven't replied. The first instructor who joins nearby gets the request in their inbox.`,
    ].join("\n");
    await gmailSend({ fromEmail: cfg.sender_email, fromName: "Hire Line Dancers Outreach", to: cfg.notify_email,
      subject: `Coverage: ${sent.length} instructors emailed for ${r.event_city}, ${r.event_region}`, body });
    await db.from("coverage_requests").update({ summary_sent_at: new Date().toISOString() }).eq("id", c.id);
    log.push(`summary ${c.id}`);
  }

  // Daily digest at 6 p.m. when there are open requests.
  const { hour, date } = localNow(cfg.send_timezone);
  const { data: state } = await db.from("coverage_state").select("last_digest_on").single();
  if (hour < 18 || state?.last_digest_on === date) return;
  const { data: open } = await db.from("coverage_requests").select("*").eq("status", "outreach");
  if (!open?.length) return;
  const since = new Date(Date.now() - 86400_000).toISOString();
  const lines: string[] = [];
  for (const c of open as Coverage[]) {
    const r = await details(db, c);
    const { data: cs } = await db.from("coverage_contacts").select("status, first_sent_at, follow_up_sent_at, replied_at").eq("request_id", c.id);
    const all = cs ?? [];
    const n = (f: (x: Record<string, string | null>) => boolean) => all.filter(f).length;
    lines.push(`${r.event_city}, ${r.event_region} (${r.event_date}): ${n((x) => !!x.first_sent_at)} emailed, ${n((x) => !!x.follow_up_sent_at)} followed up, ${n((x) => !!x.replied_at)} replied, ${n((x) => x.status === "ig_draft")} Instagram waiting. Today: ${n((x) => (x.first_sent_at ?? "") > since || (x.follow_up_sent_at ?? "") > since)} sent, ${n((x) => (x.replied_at ?? "") > since)} replies.`);
  }
  await gmailSend({ fromEmail: cfg.sender_email, fromName: "Hire Line Dancers Outreach", to: cfg.notify_email,
    subject: `Coverage: ${open.length} open request${open.length === 1 ? "" : "s"}`, body: lines.join("\n\n") });
  await db.from("coverage_state").update({ last_digest_on: date }).eq("singleton", true);
  log.push("digest");
}

export default {
  fetch: withSupabase<Db>(
    { auth: "secret:automations", cors: false, supabaseOptions: supabaseServerOptions() },
    async (req, ctx) => {
      if (req.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 });
      const db = ctx.supabaseAdmin;
      const log: string[] = [];
      const { data: cfg } = await db.rpc("coverage_get_config");
      if (!cfg || !gmailConfigured()) return Response.json({ error: "Coverage config unavailable" }, { status: 500 });
      const steps: [string, () => Promise<void>][] = [
        ["route", () => routeStep(db, cfg, log)],
        ["start", () => startStep(db, log)],
        ["discover", () => discoverStep(db, log)],
        ["research", () => researchStep(db, log)],
        ["send", () => sendStep(db, cfg, log)],
        ["replies", () => replyStep(db, cfg, log)],
        ["approved", () => approvedRepliesStep(db, cfg, log)],
        ["follow-on", () => followOnRepliesStep(db, cfg, log)],
        ["client", () => clientStep(db, cfg, log)],
        ["summary", () => summaryStep(db, cfg, log)],
      ];
      for (const [name, step] of steps) {
        try { await step(); } catch (e) { log.push(`${name} error: ${(e as Error).message}`); }
      }
      if (log.length) console.log("coverage-worker", log.join(" | "));
      return Response.json({ ok: true, log });
    },
  ),
};
