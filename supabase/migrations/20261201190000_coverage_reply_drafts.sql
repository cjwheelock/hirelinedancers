-- Replies to coverage emails: the reply text, a drafted answer CJ approves in Claude, and when it went out.
alter table public.coverage_contacts
  add column reply_from text,
  add column reply_text text,
  add column reply_message_id text,
  add column draft_reply text,
  add column reply_approved_at timestamptz,
  add column reply_sent_at timestamptz;
