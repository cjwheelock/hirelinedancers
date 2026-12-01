// Coverage outreach copy and helpers. Wording approved by CJ on December 1, 2026
// (gig emails, follow-up, Instagram message, client update). Do not edit without his approval.

export const JOIN_URL = "https://hirelinedancers.com/instructors/join";

export type RequestDetails = {
  event_type: string;
  event_date: string; // YYYY-MM-DD
  event_start_time: string | null; // HH:MM:SS
  venue_name: string | null;
  event_city: string;
  event_region: string;
  event_postal_code: string | null;
  guest_count: number | null;
  music_requests: string | null;
  venue_has_speakers: boolean | null;
  venue_has_microphone: boolean | null;
  contact_name: string;
};

const WHAT: Record<string, string> = {
  "weddings": "A wedding",
  "corporate-events": "A corporate event",
  "bachelorette-parties": "A bachelorette party",
  "bar-bat-mitzvahs": "A bar or bat mitzvah",
  "private-parties": "A private party",
  "fundraisers": "A fundraiser",
  "summer-camps": "A summer camp",
  "after-school-programs": "An after-school program",
  "fitness-classes": "A fitness class",
  "venues": "An event at a venue",
  "schools-community": "A school or community event",
};

const NOUN: Record<string, string> = {
  "weddings": "wedding",
  "bachelorette-parties": "bachelorette party",
  "private-parties": "party",
  "fundraisers": "fundraiser",
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function parts(date: string) {
  const [y, m, d] = date.split("-").map(Number);
  const weekday = DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return { y, m, d, weekday };
}

export function longDate(date: string): string {
  const p = parts(date);
  return `${p.weekday}, ${MONTHS[p.m - 1]} ${p.d}, ${p.y}`;
}

export function monthDay(date: string): string {
  const p = parts(date);
  return `${MONTHS[p.m - 1]} ${p.d}`;
}

export function shortMonthDay(date: string): string {
  const p = parts(date);
  return `${MONTHS[p.m - 1].slice(0, 3)} ${p.d}`;
}

export function clockTime(time: string | null): string | null {
  if (!time) return null;
  const [h, m] = time.split(":").map(Number);
  if (Number.isNaN(h)) return null;
  const suffix = h >= 12 ? "p.m." : "a.m.";
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m || 0).padStart(2, "0")} ${suffix}`;
}

export function place(r: RequestDetails): string {
  return `${r.event_city}, ${r.event_region}`;
}

export function detailLines(r: RequestDetails): string {
  const time = clockTime(r.event_start_time);
  const lines = [`- When: ${longDate(r.event_date)}${time ? `, ${time}` : ""}`];
  lines.push(`- Where: ${r.venue_name ? `${r.venue_name}, ${place(r)}` : `${place(r)}${r.event_postal_code ? ` (${r.event_postal_code})` : ""}`}`);
  if (r.guest_count) lines.push(`- Who: About ${r.guest_count} guests`);
  lines.push(`- What: ${WHAT[r.event_type] ?? "An event"}`);
  if (r.music_requests) lines.push(`- Music: ${r.music_requests.replace(/\s+/g, " ").trim()}`);
  const setup: string[] = [];
  if (r.venue_has_speakers !== null) setup.push(r.venue_has_speakers ? "Venue has speakers" : "No venue speakers");
  if (r.venue_has_microphone !== null) setup.push(r.venue_has_microphone ? "microphone available" : "no microphone");
  if (setup.length) lines.push(`- Setup: ${setup.join(", ")}`);
  return lines.join("\n");
}

export function gigSubject(r: RequestDetails): string {
  return `A line dance gig in ${place(r)} on ${shortMonthDay(r.event_date)}`;
}

export function joinLink(requestId: string): string {
  return `${JOIN_URL}?gig=${requestId.slice(0, 8)}`;
}

// Email to an instructor we have contacted before.
export function priorEmail(r: RequestDetails, greeting: string, link: string): string {
  return `Hi ${greeting},

I got an inquiry for a line dance instructor in ${place(r)}:

${detailLines(r)}

Is this something you'd be open to discussing with the person who reached out? If you sign up here, I can put you two in touch:
${link}

CJ`;
}

// Email to an instructor who has never heard from us.
export function newEmail(r: RequestDetails, greeting: string, link: string): string {
  return `Hi ${greeting},

I'm CJ, a dancer and the founder of Hire Line Dancers. I came across your line dance classes in the ${r.event_city} area. We help people find local instructors for weddings, company events and parties, and it's free to join.

We just got an inquiry for a line dance gig near you:

${detailLines(r)}

Is this something you'd be open to doing? If you join today, I can put you two in touch right away:
${link}

CJ`;
}

export function followUpEmail(r: RequestDetails, greeting: string, link: string): string {
  return `Hi ${greeting}, just bumping this in case it got buried. The ${r.event_city} event on ${monthDay(r.event_date)} still needs an instructor. Joining is free and I can put you in touch as soon as you do:
${link}

CJ`;
}

export function instagramMessage(r: RequestDetails, greeting: string, link: string): string {
  const bits = [WHAT[r.event_type]?.replace(/^An? /, "").toLowerCase() ?? "event"];
  if (r.guest_count) bits.push(`about ${r.guest_count} guests`);
  if (r.music_requests) bits.push(`${r.music_requests.replace(/\s+/g, " ").trim()} music`);
  const day = parts(r.event_date);
  return `Hi ${greeting}! I'm CJ, founder of Hire Line Dancers. We just got an inquiry for a line dance gig in ${r.event_city} on ${day.weekday}, ${monthDay(r.event_date)} (${bits.join(", ")}) and don't have an instructor there yet. Interested? Joining is free, and I can put you two in touch: ${link}`;
}

export function clientUpdate(r: RequestDetails): { subject: string; body: string } {
  const first = r.contact_name.trim().split(/\s+/)[0] || "";
  const noun = NOUN[r.event_type] ?? "event";
  return {
    subject: `Your ${r.event_city} line dance instructor`,
    body: `Hi${first ? ` ${first}` : ""},

Quick update: we've reached out to a few line dance instructors in the ${r.event_city} area about your ${monthDay(r.event_date)} ${noun}, and we'll connect you as soon as someone's available.

Questions in the meantime? Just reply here.

CJ`,
  };
}

const NOT_A_NAME = new Set(["dancing", "dance", "dj", "miss", "ms", "mrs", "mr", "coach", "teacher", "instructor", "the", "line", "independent", "linedance", "soul", "country"]);

function firstToken(name: string): string | null {
  const t = name.replace(/\(.*?\)/g, " ").trim().split(/\s+/)[0] ?? "";
  if (!/^[A-Z][a-zA-Z'’-]+$/.test(t) || t.length < 2 || NOT_A_NAME.has(t.toLowerCase())) return null;
  return t;
}

export function cleanBusiness(name: string): string {
  let b = name.split(/\s[-|–\/]\s|\s\/\s|,/)[0].trim();
  b = b.replace(/\b(LLC|Llc|L\.L\.C\.|Inc|INC)\b\.?/g, "").replace(/^the\s+/i, "").trim().replace(/[ ,.]+$/, "");
  if (b === b.toUpperCase()) b = b.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  return b.replace(/\s+/g, " ");
}

// First name for one person, "A and B" for a pair, otherwise the business name.
export function greetingFor(names: string[], firstName: string | null, business: string | null): string {
  const firsts = names.map(firstToken).filter((n): n is string => !!n);
  if (names.length === 2 && firsts.length === 2 && firsts[0] !== firsts[1]) return `${firsts[0]} and ${firsts[1]}`;
  const fn = firstName && firstToken(firstName) ? firstToken(firstName) : firsts[0];
  if (fn) return fn;
  if (business) return cleanBusiness(business);
  return "there";
}

// Shared inboxes of public institutions reach staff, not the instructor.
export function institutionalEmail(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  return /\.gov$|\.edu$|\.k12\.|county|library|parks|\.mil$|senior|recreation/.test(domain);
}
