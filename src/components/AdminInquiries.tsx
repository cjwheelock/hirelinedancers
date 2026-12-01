"use client";

import { FormEvent, useEffect, useState } from "react";
import { getMarketplaceClient, readableError, type MarketplaceInquiry } from "@/lib/marketplace";
import { eventTypes } from "@/data/site";
import styles from "./Marketplace.module.css";
import admin from "./AdminShell.module.css";

type AdminInquiry = MarketplaceInquiry & {
  name?: string | null;
  email?: string | null;
  location?: string | null;
  time_zone?: string | null;
  reply_by_date?: string | null;
};

type AdminMatchingRequest = {
  id: string;
  created_at: string;
  status: string;
  search_query: string | null;
  contact_name: string;
  contact_email: string;
  contact_phone: string | null;
  event_type: string | null;
  event_date: string | null;
  event_start_time: string | null;
  time_zone: string | null;
  venue_name: string | null;
  event_city: string | null;
  event_region: string | null;
  event_postal_code: string | null;
  guest_count: number | null;
  budget_range: string | null;
  music_requests: string | null;
  venue_has_speakers: boolean | null;
  venue_has_microphone: boolean | null;
  message: string | null;
  coverage_requests: { status: string; routed_inquiry_id: string | null } | null;
};

const PAGE_SIZE = 50;
const MATCHING_PAGE_SIZE = 10;
const matchingFields = ["contact_name", "contact_email", "contact_phone", "event_city", "event_region", "event_postal_code", "search_query", "venue_name"];
const matchingColumns = "id,created_at,status,search_query,contact_name,contact_email,contact_phone,event_type,event_date,event_start_time,time_zone,venue_name,event_city,event_region,event_postal_code,guest_count,budget_range,music_requests,venue_has_speakers,venue_has_microphone,message,coverage_requests(status,routed_inquiry_id)";

function eventTypeLabel(value: string | null | undefined) {
  if (!value) return null;
  return eventTypes.find((item) => item.slug === value)?.label ?? value.replaceAll("-", " ").replaceAll("_", " ");
}

// Medium dates, matching the inbox. Date-only values are read at midday so the
// viewer's time zone cannot move them to the previous day.
function formatDate(value: string | null | undefined, includeTime = false) {
  if (!value) return null;
  const date = new Date(value.length === 10 ? `${value}T12:00:00` : value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, includeTime ? { dateStyle: "medium", timeStyle: "short" } : { dateStyle: "medium" }).format(date);
}

function statusLabel(value: string | null | undefined) {
  if (value === "declined") return "Unavailable";
  return (value || "unknown").replaceAll("_", " ");
}

function statusChipClass(value: string | null | undefined) {
  if (value === "awaiting_response") return admin.chipAmber;
  if (value === "active" || value === "booked") return admin.chipPine;
  if (value === "timed_out") return admin.chipAlert;
  return "";
}
const searchFields = ["contact_name", "contact_email", "company_name", "instructor_name", "event_city", "event_region", "name", "email", "location"];

// Quote PostgREST filter values, escaping its grammar and LIKE wildcards.
export function inquirySearchFilter(value: string, fields = searchFields) {
  const literal = value.trim().replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "\\%").replaceAll("_", "\\_");
  return fields.map((field) => `${field}.ilike."%${literal}%"`).join(",");
}

export function AdminInquiries({ onOpenThread, focusInquiryId = null }: { onOpenThread: (threadId: string) => void; focusInquiryId?: string | null }) {
  const [selectedInquiryId, setSelectedInquiryId] = useState(focusInquiryId);
  const [rows, setRows] = useState<AdminInquiry[]>([]);
  const [count, setCount] = useState(0);
  const [page, setPage] = useState(0);
  const [draftSearch, setDraftSearch] = useState("");
  const [search, setSearch] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [matchingRows, setMatchingRows] = useState<AdminMatchingRequest[]>([]);
  const [matchingCount, setMatchingCount] = useState(0);
  const [matchingPage, setMatchingPage] = useState(0);
  const [matchingLoading, setMatchingLoading] = useState(true);
  const [matchingError, setMatchingError] = useState<string | null>(null);
  const [threadNotice, setThreadNotice] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setRows([]);
    async function load() {
      try {
        const client = getMarketplaceClient();
        if (!client) throw new Error("Marketplace connection unavailable.");
        // Existing admin-only SELECT policy governs access. No time/status/thread filter:
        // historical inquiries without message threads remain visible here.
        let query = client.from("inquiries").select("*", { count: "exact" })
          .order("created_at", { ascending: false }).order("id", { ascending: false });
        if (selectedInquiryId) query = query.eq("id", selectedInquiryId);
        if (search) query = query.or(inquirySearchFilter(search));
        const result = await query.range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1).abortSignal(controller.signal);
        if (!active) return;
        if (result.error) throw result.error;
        const total = result.count ?? 0;
        setCount(total);
        if (page > 0 && page * PAGE_SIZE >= total) {
          setPage(Math.max(0, Math.ceil(total / PAGE_SIZE) - 1));
          return;
        }
        setRows((result.data ?? []) as AdminInquiry[]);
      } catch (failure) {
        if (active) setError(readableError(failure));
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; controller.abort(); };
  }, [page, search, refresh, selectedInquiryId]);

  useEffect(() => {
    if (selectedInquiryId) return;
    let active = true;
    const controller = new AbortController();
    setMatchingLoading(true);
    setMatchingError(null);
    setMatchingRows([]);
    async function loadMatching() {
      try {
        const client = getMarketplaceClient();
        if (!client) throw new Error("Marketplace connection unavailable.");
        // Both tables enforce an existing admin-only SELECT policy.
        let query = client.from("matching_requests").select(matchingColumns, { count: "exact" })
          .order("created_at", { ascending: false }).order("id", { ascending: false });
        if (search) query = query.or(inquirySearchFilter(search, matchingFields));
        const result = await query.range(matchingPage * MATCHING_PAGE_SIZE, (matchingPage + 1) * MATCHING_PAGE_SIZE - 1).abortSignal(controller.signal);
        if (!active) return;
        if (result.error) throw result.error;
        const total = result.count ?? 0;
        setMatchingCount(total);
        if (matchingPage > 0 && matchingPage * MATCHING_PAGE_SIZE >= total) {
          setMatchingPage(Math.max(0, Math.ceil(total / MATCHING_PAGE_SIZE) - 1));
          return;
        }
        // This inverse relationship is to-one because matching_request_id is unique.
        setMatchingRows((result.data ?? []) as unknown as AdminMatchingRequest[]);
      } catch (failure) {
        if (active) setMatchingError(readableError(failure));
      } finally {
        if (active) setMatchingLoading(false);
      }
    }
    void loadMatching();
    return () => { active = false; controller.abort(); };
  }, [matchingPage, refresh, search, selectedInquiryId]);

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    setPage(0);
    setMatchingPage(0);
    setSelectedInquiryId(null);
    setSearch(draftSearch.trim());
    setRefresh((value) => value + 1);
  }

  async function openThread(inquiryId: string) {
    const client = getMarketplaceClient();
    if (!client) return;
    setOpeningId(inquiryId);
    setThreadNotice(null);
    try {
      const result = await client.rpc("get_inquiry_primary_thread", { p_inquiry_id: inquiryId });
      if (result.error) throw result.error;
      if (result.data) onOpenThread(result.data as string);
      else setThreadNotice("This inquiry has no message thread. Its submitted details are shown below.");
    } catch (failure) {
      setThreadNotice(readableError(failure));
    } finally {
      setOpeningId(null);
    }
  }

  return (
    <section className={admin.card} aria-label="All inquiries">
      <div className={admin.cardHeader}>
        <h2>All inquiries</h2>
        <button className={styles.secondaryButton} type="button" disabled={loading || (!selectedInquiryId && matchingLoading)} onClick={() => setRefresh((value) => value + 1)}>Refresh</button>
      </div>
      {selectedInquiryId ? <button type="button" className={styles.secondaryButton} onClick={() => { setSelectedInquiryId(null); setPage(0); }}>View all inquiries</button> : null}
      <form className={admin.inquirySearch} onSubmit={submitSearch}>
        <label className={styles.field}>
          <span>Search name, email, company, instructor or city</span>
          <input type="search" value={draftSearch} maxLength={200} onChange={(event) => setDraftSearch(event.target.value)} />
        </label>
        <button className={styles.secondaryButton} type="submit">Search</button>
      </form>
      {!selectedInquiryId ? <section className={admin.inquirySection} aria-labelledby="admin-matching-requests">
        <h3 id="admin-matching-requests">Matching requests</h3>
        {matchingLoading ? <p role="status">Loading matching requests...</p> : matchingError ? <p className={styles.error} role="alert">{matchingError}</p> : <>
          <p className={admin.cardNote} role="status">{matchingCount} {matchingCount === 1 ? "matching request" : "matching requests"}</p>
          <div className={admin.inquiryList}>
            {matchingRows.map((request) => {
              const coverage = request.coverage_requests;
              const routedInquiryId = coverage?.routed_inquiry_id;
              const location = [request.event_city, request.event_region].filter(Boolean).join(", ");
              const label = coverage?.status === "closed" || request.status === "closed" ? "Closed"
                : routedInquiryId ? "Instructor assigned" : "Finding an instructor";
              return <details className={admin.inquiryItem} key={request.id}>
                <summary>
                  <span className={admin.inquirySummaryMain}>
                    <strong>{request.contact_name || "Individual organizer"}</strong>
                    <span>{[eventTypeLabel(request.event_type), location, formatDate(request.event_date)].filter(Boolean).join(" · ")}</span>
                    <small>Submitted {formatDate(request.created_at, true)}</small>
                  </span>
                  <span className={`${admin.chip} ${routedInquiryId ? admin.chipPine : label === "Closed" ? "" : admin.chipAmber}`}>{label}</span>
                </summary>
                <div className={admin.inquiryBody}>
                  <dl className={admin.inquiryFacts}>
                    {[
                      ["Contact", request.contact_name], ["Email", request.contact_email], ["Phone", request.contact_phone],
                      ["Event type", eventTypeLabel(request.event_type)], ["Event date", formatDate(request.event_date)],
                      ["Start time", request.event_start_time], ["Time zone", request.time_zone], ["Venue", request.venue_name],
                      ["City / region", location], ["Postal code", request.event_postal_code], ["Search location", request.search_query],
                      ["Guest count", request.guest_count], ["Budget", request.budget_range], ["Music requests", request.music_requests],
                      ["Venue speakers", request.venue_has_speakers == null ? null : request.venue_has_speakers ? "Yes" : "No"],
                      ["Venue microphone", request.venue_has_microphone == null ? null : request.venue_has_microphone ? "Yes" : "No"],
                      ["Message", request.message], ["Request ID", request.id]
                    ].map(([field, value]) => value != null && value !== "" ? <div key={field}><dt>{field}</dt><dd>{value}</dd></div> : null)}
                  </dl>
                  {routedInquiryId ? <button type="button" className={styles.secondaryButton} disabled={openingId !== null} onClick={() => void openThread(routedInquiryId)}>{openingId === routedInquiryId ? "Loading..." : "View conversation"}</button> : null}
                </div>
              </details>;
            })}
          </div>
          {matchingCount > MATCHING_PAGE_SIZE ? <div className={admin.pager} aria-label="Matching request pages">
            <button type="button" className={styles.secondaryButton} disabled={matchingPage === 0} onClick={() => setMatchingPage((value) => value - 1)}>Previous</button>
            <span>Page {matchingPage + 1} of {Math.ceil(matchingCount / MATCHING_PAGE_SIZE)}</span>
            <button type="button" className={styles.secondaryButton} disabled={(matchingPage + 1) * MATCHING_PAGE_SIZE >= matchingCount} onClick={() => setMatchingPage((value) => value + 1)}>Next</button>
          </div> : null}
        </>}
      </section> : null}
      {!selectedInquiryId ? <h3>Instructor inquiries</h3> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {threadNotice ? <p className={styles.notice} role="status">{threadNotice}</p> : null}
      {loading ? <p role="status">Loading inquiries...</p> : !error ? <>
        <p className={admin.cardNote} role="status">{count} {count === 1 ? "inquiry" : "inquiries"}{count ? ` · ${page * PAGE_SIZE + 1}–${Math.min((page + 1) * PAGE_SIZE, count)}` : ""}</p>
        <div className={admin.inquiryList}>
          {rows.map((inquiry) => <details className={admin.inquiryItem} key={inquiry.id} open={selectedInquiryId === inquiry.id || undefined}>
            <summary>
              <span className={admin.inquirySummaryMain}>
                <strong>{inquiry.contact_name || inquiry.name || inquiry.company_name || "Individual organizer"}</strong>
                <span>{[inquiry.instructor_name || "Instructor", eventTypeLabel(inquiry.event_type), inquiry.event_city, formatDate(inquiry.event_date)].filter(Boolean).join(" · ")}</span>
                <small>Submitted {formatDate(inquiry.created_at, true)}</small>
              </span>
              <span className={`${admin.chip} ${statusChipClass(inquiry.status)}`}>{statusLabel(inquiry.status)}</span>
            </summary>
            <div className={admin.inquiryBody}>
              <dl className={admin.inquiryFacts}>
                {[
                  ["Contact", inquiry.contact_name || inquiry.name], ["Email", inquiry.contact_email || inquiry.email], ["Phone", inquiry.contact_phone_e164],
                  ["Company", inquiry.company_name], ["Instructor", inquiry.instructor_name], ["Event type", eventTypeLabel(inquiry.event_type)],
                  ["Event date", formatDate(inquiry.event_date)], ["Start time", inquiry.event_start_time], ["Venue", inquiry.venue_name],
                  ["City / region", [inquiry.event_city, inquiry.event_region].filter(Boolean).join(", ")], ["Postal code", inquiry.event_postal_code],
                  ["Location", inquiry.location], ["Time zone", inquiry.time_zone], ["Reply by", formatDate(inquiry.reply_by_date)],
                  ["Guest count", inquiry.guest_count], ["Budget", inquiry.budget_range], ["Music requests", inquiry.music_requests],
                  ["Venue speakers", inquiry.venue_has_speakers == null ? null : inquiry.venue_has_speakers ? "Yes" : "No"],
                  ["Venue microphone", inquiry.venue_has_microphone == null ? null : inquiry.venue_has_microphone ? "Yes" : "No"],
                  ["Message", inquiry.message], ["Booking outcome", inquiry.booking_outcome?.replaceAll("_", " ")],
                  ["Booking event date", formatDate(inquiry.booking_event_date)], ["Outcome note", inquiry.outcome_note],
                  ["Completion", inquiry.completion_status?.replaceAll("_", " ")],
                  ["First response", inquiry.first_responded_at ? formatDate(inquiry.first_responded_at, true) : null],
                  ["Inquiry ID", inquiry.id]
                ].map(([label, value]) => value != null && value !== "" ? <div key={label}><dt>{label}</dt><dd>{value}</dd></div> : null)}
              </dl>
              <div>
                <button type="button" className={styles.secondaryButton} disabled={openingId !== null} onClick={() => void openThread(inquiry.id)}>{openingId === inquiry.id ? "Loading..." : "View conversation"}</button>
              </div>
            </div>
          </details>)}
        </div>
        <div className={admin.pager} aria-label="Inquiry pages">
          <button type="button" className={styles.secondaryButton} disabled={page === 0} onClick={() => setPage((value) => value - 1)}>Previous</button>
          <span>Page {page + 1} of {Math.max(1, Math.ceil(count / PAGE_SIZE))}</span>
          <button type="button" className={styles.secondaryButton} disabled={(page + 1) * PAGE_SIZE >= count} onClick={() => setPage((value) => value + 1)}>Next</button>
        </div>
      </> : null}
    </section>
  );
}
