-- Flow Dictation — Supabase schema
-- Run this in the Supabase dashboard SQL editor.

-- Shifts: created only via "Start New Shift" (or silently on first-ever save).
-- is_active marks the current shift server-side (see the Active shift section
-- below for the uniqueness index and backfill).
create table if not exists shifts (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  started_at timestamptz not null default now(),
  last_activity_at timestamptz not null default now(),
  is_active boolean not null default false
);

-- Historical study types for the Draft page combobox (ordered by most recently used)
create table if not exists study_types (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  last_used_at timestamptz not null default now()
);

-- Reports. id is the yyyymmddhhmm save timestamp (with -2/-3... suffix on collision)
create table if not exists reports (
  id text primary key,
  shift_id uuid references shifts(id),
  study_type text,
  study_id_label text,
  report_type text not null default 'complete' check (report_type in ('prelim', 'complete')),
  raw_text text not null,
  draft_text text not null,
  edits_json jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  final_text text,
  final_saved_at timestamptz,
  -- Read-out: verbal attending feedback jotted per study, and when (if ever)
  -- it was integrated into the draft via edit cards
  readout_notes text,
  notes_integrated_at timestamptz,
  -- RPR grade as ACTUALLY assigned by the attending/QA — manual documentation only,
  -- never AI-generated. RPR1 concordant · RPR2 minor discrepancy, unlikely clinical
  -- significance · RPR3 moderate, possible significance · RPR4 major, likely significance
  rpr_grade text check (rpr_grade in ('RPR1', 'RPR2', 'RPR3', 'RPR4')),
  rpr_note text   -- "what I missed / lesson" free text
);

-- If the reports table already exists, run these instead of re-creating it:
-- alter table reports add column if not exists rpr_grade text check (rpr_grade in ('RPR1', 'RPR2', 'RPR3', 'RPR4'));
-- alter table reports add column if not exists rpr_note text;
-- If upgrading from the AI-grading version (column was rpr_rationale):
-- alter table reports rename column rpr_rationale to rpr_note;
-- Optionally wipe old AI-generated grades/rationales so only real attending grades remain:
-- update reports set rpr_grade = null, rpr_note = null;

create index if not exists reports_shift_id_idx on reports (shift_id, created_at desc);

-- Assist page feedback (thumbs up/down + optional comment per response)
create table if not exists assist_feedback (
  id uuid primary key default gen_random_uuid(),
  timestamp timestamptz not null default now(),
  action_type text,          -- describe | reword | proofread | impression | freeform
  user_input text,
  model_response text,
  rating text check (rating in ('up', 'down')),
  comment text
);

-- The server uses the service-role key, which bypasses RLS. Enable RLS so the
-- anon key (if ever exposed) cannot read these tables directly.
alter table shifts enable row level security;
alter table study_types enable row level security;
alter table reports enable row level security;
alter table assist_feedback enable row level security;

-- ============================================================
-- Read-out workflow (added later — run this section on its own if
-- the tables above already exist in your database)
-- ============================================================

alter table reports add column if not exists readout_notes text;
alter table reports add column if not exists notes_integrated_at timestamptz;

-- Drives the Draft list dots: read_out_at (manually marked as read out with the
-- attending) and finalized_at ("Save Final" — done, sorts to the bottom).
alter table reports add column if not exists read_out_at timestamptz;
alter table reports add column if not exists finalized_at timestamptz;

-- Section (subspecialty) — manual only, set once per shift. The shift carries
-- the current setting (shifts.subspecialty) and every report save stamps it
-- onto the report at that moment; reports.subspecialty stays the source of
-- truth for filtering. The stamp is written once — changing the shift's
-- section mid-way never rewrites earlier cases. Never derived, mapped, or
-- backfilled. Free text typed via "Other" is stored verbatim.
alter table reports add column if not exists subspecialty text;
create index if not exists reports_subspecialty_idx on reports (subspecialty);
alter table report_sections add column if not exists subspecialty text;
alter table shifts add column if not exists subspecialty text;

-- Finalized reports kept whole, alongside their findings/impression split when
-- those sections can be detected. One row per report, so a findings+impression
-- pair is intrinsically matched and ready to export as training data.
-- findings/impression are nullable on purpose: a prelim that is impression-only
-- (or any report whose headings don't parse) is still stored in full.
create table if not exists report_sections (
  id bigint generated always as identity primary key,
  report_id text not null references reports(id) on delete cascade,
  source text not null default 'final',      -- which text it came from: 'final' | 'draft'
  study_type text,
  full_text text not null,                   -- always the complete report
  findings text,                             -- null when no FINDINGS section was found
  impression text,                           -- null when no IMPRESSION section was found
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (report_id, source)                 -- re-saving a final updates its row
);
create index if not exists report_sections_study_type_idx on report_sections (study_type);
-- Complete pairs are what training reads; index them for that query
create index if not exists report_sections_paired_idx on report_sections (created_at desc)
  where findings is not null and impression is not null;
alter table report_sections enable row level security;

-- Previous draft_text values, written on every re-save, so "See recent changes"
-- can diff the current draft against the one before it.
create table if not exists report_revisions (
  id bigint generated always as identity primary key,
  report_id text not null references reports(id) on delete cascade,
  draft_text text not null,
  created_at timestamptz not null default now()
);
create index if not exists report_revisions_report_idx on report_revisions (report_id, id desc);
alter table report_revisions enable row level security;

-- ============================================================
-- Active shift (added later — run this section on its own if the
-- tables above already exist in your database)
-- ============================================================

-- The "current shift" selection lives server-side so every browser/device
-- agrees on it. The partial unique index makes >1 active shift impossible
-- at the database level.
alter table shifts add column if not exists is_active boolean not null default false;
create unique index if not exists one_active_shift on shifts (is_active) where is_active;

-- Backfill: if nothing is active yet, activate the most recently started shift
update shifts set is_active = true
where id = (select id from shifts order by started_at desc limit 1)
  and not exists (select 1 from shifts where is_active);

-- ============================================================
-- Assist chat history (added later — run this section on its own
-- if the tables above already exist in your database)
-- ============================================================

-- Persistent Assist chat log. Server-side so history follows the login across
-- browsers/devices. Never cleared by the app. bigint identity id gives a
-- guaranteed insert order even when a user+assistant pair shares a timestamp.
create table if not exists assist_messages (
  id bigint generated always as identity primary key,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  action_type text,          -- describe | reword | proofread | impression | fullreport | synthesize | freeform
                             -- ('radqa' appears in rows saved before the Quick Rad Question action was removed)
  created_at timestamptz not null default now()
);

alter table assist_messages enable row level security;

-- Chats (2026-11): every Assist exchange belongs to a chat; the old single
-- stream becomes the "Earlier conversations" chat. Mirrored by
-- ensureChatSchema() in server.js (idempotent both ways). scrubbed_at follows
-- the report posture: set when the destructive scrub's model pass ran over
-- every message; cleared again whenever a new message lands.
create table if not exists assist_chats (
  id uuid primary key default gen_random_uuid(),
  title text,
  pinned boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),   -- bumped on every message
  last_action_type text,
  scrubbed_at timestamptz
);
create index if not exists assist_chats_order_idx on assist_chats (pinned desc, updated_at desc);
alter table assist_chats enable row level security;
alter table assist_messages add column if not exists chat_id uuid references assist_chats(id) on delete cascade;
create index if not exists assist_messages_chat_idx on assist_messages (chat_id, created_at);
alter table assist_feedback add column if not exists chat_id uuid references assist_chats(id) on delete set null;
-- Migration: attach every existing message to one chat, then require chat_id
do $$
declare earlier uuid;
begin
  if exists (select 1 from assist_messages where chat_id is null) then
    select id into earlier from assist_chats where title = 'Earlier conversations' limit 1;
    if earlier is null then
      insert into assist_chats (title, created_at, updated_at)
        select 'Earlier conversations', min(created_at), max(created_at) from assist_messages where chat_id is null
        returning id into earlier;
    end if;
    update assist_messages set chat_id = earlier where chat_id is null;
  end if;
end $$;
alter table assist_messages alter column chat_id set not null;

-- ============================================================
-- Knowledge layer (added later — run this section on its own if
-- the tables above already exist in your database)
-- ============================================================

-- Exemplar reports: user-pasted gold-standard reports + imported PARROT reports
create table if not exists exemplar_reports (
  id uuid primary key default gen_random_uuid(),
  study_type text,
  title text,
  body text not null,
  notes text,
  source text not null default 'user',   -- 'user' | 'parrot'
  created_at timestamptz not null default now()
);
create index if not exists exemplar_reports_study_type_idx on exemplar_reports (study_type);
create index if not exists exemplar_reports_source_idx on exemplar_reports (source);

-- Reporting style rules, grouped by section (e.g. general, findings, impressions)
create table if not exists style_guide (
  id uuid primary key default gen_random_uuid(),
  section text not null default 'general',
  rule text not null,
  created_at timestamptz not null default now()
);

-- Radiology register/phrasing reference entries
-- categories: findings_phrasing, impression_phrasing, hedging, negatives,
--             measurements, comparison, modality_conventions, words_to_avoid
create table if not exists rad_language (
  id uuid primary key default gen_random_uuid(),
  category text not null,
  content text not null,
  created_at timestamptz not null default now()
);

alter table exemplar_reports enable row level security;
alter table style_guide enable row level security;
alter table rad_language enable row level security;

-- ============================================================
-- Review-quality telemetry (added 2026-08 — run this section on
-- its own if the tables above already exist). The server also
-- ensures this schema at startup, so running it manually is a
-- no-op safety net.
-- ============================================================

-- One row per Review/read-out suggestion at generation time, including
-- suggestions the server dropped in validation (disposition
-- 'dropped_validation' — the fabrication-rate metric). edits_json on reports
-- stays the app's working copy; this table is the analytics layer.
create table if not exists review_events (
  id bigint generated always as identity primary key,
  report_id text not null references reports(id) on delete cascade,
  source text not null check (source in ('review', 'readout', 'assist')),
  model text,
  batch_id uuid not null,               -- groups one model call's suggestions
  latency_ms int,                       -- model call wall time; identical across a batch
  created_at timestamptz not null default now(),
  category text,
  target_section text,
  original_text text,
  suggested_text text,
  reason text,
  evidence_impression text,
  evidence_findings text,
  disposition text check (disposition in
    ('accepted', 'rejected', 'edited', 'dropped_validation', 'undecided')),
  adopted_text text,                    -- what was applied when disposition='edited'
  helpful boolean,                      -- 👍/👎 on the suggestion itself
  feedback_note text,                   -- optional short comment
  decided_at timestamptz,
  scrubbed_at timestamptz               -- set by the finalization scrub
);
create index if not exists review_events_report_idx on review_events (report_id);
create index if not exists review_events_disposition_idx on review_events (disposition);
create index if not exists review_events_category_idx on review_events (category);
create index if not exists review_events_created_idx on review_events (created_at);
alter table review_events enable row level security;

-- Assist feedback gains the same model/latency telemetry
alter table assist_feedback add column if not exists model text;
alter table assist_feedback add column if not exists latency_ms int;

-- ============================================================
-- Per-call cost ledger (added 2026-08 — run this section on its
-- own if the tables above already exist). The server also ensures
-- this schema at startup, so running it manually is a no-op there.
-- ============================================================

-- One row per model call — EVERY call, including passes with no user-facing
-- output (detect, scrub). call_type is the usage logger's label: 'review',
-- 'readout_integrate', 'detect', 'scrub', 'assist_proofread', 'assist_reword',
-- 'assist_describe', 'assist_impression', 'assist_fullreport',
-- 'assist_fullreport_impression', 'assist_radqa', 'assist_freetext',
-- 'assist_ddx', 'assist_prelim', 'synthesize' — deliberately unconstrained
-- so new labels need no migration.
-- Rows carry tokens/cost/type only, never report text — exempt from the
-- finalization scrub, retained indefinitely. This table is the source of
-- truth for spend: /api/usage/summary and the admin dashboard both read it,
-- so their totals survive restarts and always agree.
-- input_tokens includes search-tool prompt tokens; output_tokens includes
-- thinking tokens — the billed quantities, matching est_cost.
-- report_id has no FK on purpose: ledger rows outlive their reports.
create table if not exists api_calls (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  call_type text not null,
  model text not null,
  report_id text,
  input_tokens int,
  output_tokens int,
  cached_tokens int,
  latency_ms int,
  est_cost numeric not null
);
create index if not exists api_calls_created_idx on api_calls (created_at);
create index if not exists api_calls_call_type_idx on api_calls (call_type);
create index if not exists api_calls_model_idx on api_calls (model);
alter table api_calls enable row level security;

-- Dual-provider routing (2026-08): model now carries either provider's ids
-- (gemini-* or claude-*). Claude prompt-cache READS land in cached_tokens
-- (same column as Gemini's implicit cache hits, different billing multiplier
-- applied in code); cache WRITES — a billing category Gemini doesn't have —
-- get their own column so est_cost stays reconcilable from token counts.
alter table api_calls add column if not exists cache_write_tokens int;

-- Suggestion rows and assist feedback link back to the ledger row of the call
-- that produced them (review_events.model/batch_id stay convenience copies;
-- api_calls is authoritative for cost/tokens/latency).
alter table review_events add column if not exists api_call_id uuid references api_calls(id);
alter table assist_feedback add column if not exists api_call_id uuid references api_calls(id);

-- Assist quick-action usage (2026-09): one row per Assist send, keyed by the
-- chip that was armed ('freetext' = none). Counts button presses, not model
-- calls — multi-call actions and fallbacks can't skew it. No text columns:
-- exempt from the scrub, retained indefinitely, like api_calls.
create table if not exists assist_actions (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  action text not null
);
create index if not exists assist_actions_created_idx on assist_actions (created_at);
alter table assist_actions enable row level security;

-- Runtime app settings (2026-09): key/value overrides set from the Profile
-- page — app_username, app_password (scrypt hash, never plaintext),
-- google_email (linked sign-in). Env vars remain the seed/fallback.
create table if not exists app_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
alter table app_settings enable row level security;

-- Cost dashboard (2026-09): the web-search fee component of est_cost
-- (Anthropic per-query / Gemini grounding per-call), split out per row so
-- token cost and search cost can be reported separately. Default 0 backfills
-- every pre-existing row.
alter table api_calls add column if not exists search_cost numeric not null default 0;

-- Draft-list visibility (2026-09): cleared_at hides a study from the Draft
-- working list without touching the record — it stays on Final, Review, in
-- exports and telemetry, and clearing is reversible (set back to null).
-- Saving an attending final stamps it too, so both paths agree.
alter table reports add column if not exists cleared_at timestamptz;

-- ============================================================
-- Assist: back to ONE conversation, referenced report, preferences
-- (2026-12 — run this section on its own if the tables above already
-- exist). Mirrored by ensureChatSchema() / ensurePreferencesSchema() /
-- ensureTelemetrySchema() in server.js; idempotent both ways.
-- ============================================================

-- Scrub state is per message. The message-age scrub (any message older than
-- CHAT_SCRUB_IDLE_DAYS with scrubbed_at null) is OFF unless the server runs
-- with CHAT_SCRUB_ENABLED=true (2026-12): by default nothing on the DR side is
-- rewritten on a timer, and POST /api/chats/scrub-inactive answers
-- {disabled:true}. Messages scrubbed before the switch stay as they are.
-- referenced_report_id on a message records
-- which report was in context for that exchange — history, so no FK; the
-- live attachment on the chat row follows the report (set null on delete).
alter table assist_messages add column if not exists scrubbed_at timestamptz;
alter table assist_messages add column if not exists referenced_report_id text;
alter table assist_chats add column if not exists referenced_report_id text references reports(id) on delete set null;
create index if not exists assist_messages_scrub_due_idx on assist_messages (created_at) where scrubbed_at is null;

-- Every message of every chat moves to the canonical "Main" row (the id is
-- MAIN_CHAT_ID's default in server.js); emptied chat rows are deleted. Ids and
-- created_at are untouched, so the merged stream stays in chronological
-- order. Aborts (rolling back) if the message count would change.
do $$
declare
  main constant uuid := '00000000-0000-4000-8000-0000000000fd';
  before_n int;
  after_n int;
begin
  select count(*) into before_n from assist_messages;
  insert into assist_chats (id, title) values (main, 'Main') on conflict (id) do nothing;
  update assist_messages m set scrubbed_at = c.scrubbed_at
    from assist_chats c
   where m.chat_id = c.id and c.id <> main and c.scrubbed_at is not null and m.scrubbed_at is null;
  update assist_messages set chat_id = main where chat_id is distinct from main;
  update assist_feedback set chat_id = main where chat_id is not null and chat_id <> main;
  delete from assist_chats where id <> main;
  select count(*) into after_n from assist_messages;
  if after_n <> before_n then
    raise exception 'single-chat migration would change the message count (% -> %)', before_n, after_n;
  end if;
  update assist_chats c set
      created_at = coalesce((select min(created_at) from assist_messages), c.created_at),
      updated_at = coalesce((select max(created_at) from assist_messages), c.updated_at),
      scrubbed_at = null
   where c.id = main;
end $$;

-- "Apply to draft" stages Assist answers as edit cards: a third source
alter table review_events drop constraint if exists review_events_source_check;
alter table review_events add constraint review_events_source_check
  check (source in ('review', 'readout', 'assist'));

-- Assist preferences: standing instructions appended to every Assist system
-- prompt. One row for now ('default'); user_id is the multi-user key.
create table if not exists user_preferences (
  user_id text primary key default 'default',
  content text not null default '',
  updated_at timestamptz not null default now()
);
alter table user_preferences enable row level security;
-- DR | IR switch (2026-12): the side and the tab on each side that were open
-- last, {mode, dr_tab, ir_tab}. Follows the login; a deep link wins on load.
alter table user_preferences add column if not exists ui_state jsonb not null default '{}'::jsonb;
insert into user_preferences (user_id, content) values ('default',
'- When editing or reviewing report text, show changes in the context of the full passage, not isolated snippets.
- Never number impression items (PowerScribe paste drops numbering).
- No patient age/sex in drafted clinical indications.
- Filled templates come back as clean text with no bracketed placeholders; items still to confirm go in notes below the report.
- Spine CT: summarize across levels, don''t fill level-by-level.')
on conflict (user_id) do nothing;

-- ============================================================
-- IR note templates (2026-12). One record per document type. Seeded by
-- ensureIrSchema() in server.js from ir.DEFAULT_TEMPLATES; rows are
-- user-edited from Settings after that. Each save bumps `version` and
-- copies the previous record to ir_template_versions (below). IR source
-- text, notes, plans and chat ARE stored — see "IR workspace storage".
-- variants: [{key, label, focus}] — the progress note's procedure picker.
-- ============================================================
create table if not exists ir_templates (
  key text primary key,                 -- document type; api_calls.call_type is 'ir_' || key
  name text not null,
  body text not null,                   -- section order + fixed stock phrases
  style_rules text not null default '',
  variants jsonb not null default '[]'::jsonb,
  sort_order int not null default 100,
  updated_at timestamptz not null default now()
);
alter table ir_templates enable row level security;

-- ============================================================
-- IR workspace storage (2026-12). Everything in the IR workspace is stored;
-- there is no flag and no automatic purge. Mirrored by ensureIrSchema() in
-- server.js, idempotent both ways.
--
--   1. IR and DR data never share a table. Everything here is ir_*; the DR
--      tables (reports, assist_*, review_events, …) are untouched.
--   2. ir_patients holds ONE raw copy of the identifiers, encrypted by the
--      app (AES-256-GCM, key from env IR_KEY): ident_ct / ident_iv /
--      ident_tag hold {name:{last,first}, mrn, dob, sex, accession}.
--      key_version covers rotation; nothing is prefixed to the ciphertext.
--   3. Every free-text column (*_redacted, facts, overview, went, learned)
--      holds TOKEN-FORM text exactly as the request-time redaction produced
--      it ([NAME_1], [DATE_2], …), and the row carries the token → original
--      map it needs, encrypted the same way (map_ct / map_iv / map_tag).
--      Display = decrypt the map and restore. A map that is gone or cannot
--      be decrypted means the tokens are shown as they are.
--   4. mrn_hash / name_hash are HMAC-SHA256(IR_KEY, normalized value), so a
--      pasted MRN finds its patient without decrypting any row.
--   5. "De-identify this patient" nulls ident_*, the hashes and every map_*
--      on that patient's rows and sets scrubbed = true. Irreversible, manual.
--      The destructive report scrub (patternScrub + model pass) never runs
--      on these tables.
--   6. Dates. No patient table holds a full date or timestamp in plaintext:
--      at most a month ('2026-12') for sorting and the Workbook. The consult
--      date sits in the identifier blob; a case date and each row's
--      timestamp sit in that row's encrypted blob beside the map
--      ({m: map, at, date}); a plan event has its own at_ct/at_iv/at_tag.
--      Dates inside stored text are tokens like any identifier. Order within
--      a month comes from identity ids and the ir_touch_seq counter.
--      De-identifying a patient removes these with the maps: the month stays.
-- ============================================================
create sequence if not exists ir_record_seq;
create sequence if not exists ir_touch_seq;        -- orders 'most recently opened / rated' without a timestamp

-- A shift is one list of patients. The current shift is the newest one
-- (started_at); a date can have more than one (day into night). Its date and
-- Day/Night are recorded from the clock in America/New_York for the Workbook
-- and are never asked for; they are operational, not patient data, so the
-- date is plaintext. A patient belongs to at most one shift; starting a new
-- shift moves the patients that are carried over and leaves the rest on the
-- shift they were on. Nothing is deleted. De-identifying a patient takes them
-- off their shift: shift_id and each carry-over event's from_shift_id are
-- nulled and only the month is kept, so none of that patient's rows resolves
-- to a full date.
create table if not exists ir_shifts (
  id bigint generated always as identity primary key,
  shift_date date not null,
  started_at timestamptz not null default now(),          -- when it was created; the newest shift is the current one
  carried_from_shift_id bigint references ir_shifts(id) on delete set null,
  note text not null default '',
  shift_type text not null default 'Day' check (shift_type in ('Day', 'Night'))   -- Day from 6 to 18, filled from the clock
);
alter table ir_shifts add column if not exists shift_type text not null default 'Day' check (shift_type in ('Day', 'Night'));
-- One shift per date was the rule until 2026-12-26; a date can now have several. Rows are untouched.
alter table ir_shifts drop constraint if exists ir_shifts_shift_date_key;

create table if not exists ir_patients (
  id uuid primary key default gen_random_uuid(),
  record_no text unique not null,                -- 'IR-0001', shown in the workbook instead of a name
  status text not null default 'indeterminate' check (status in ('ready', 'pending', 'indeterminate', 'deferred', 'signed_off')),
  outpatient boolean not null default false,     -- signed off with an outpatient plan
  procedure_key text,                            -- ir_procedures.key
  sedation text not null default 'Moderate',
  attending text not null default '',            -- staff last name, not patient data
  consented boolean not null default false,
  complete boolean not null default false,       -- "Procedure complete"
  scrubbed_in boolean not null default false,    -- "I scrubbed in"
  facts jsonb not null default '{}'::jsonb,      -- filed fields + plan date/comment, token form
  overview jsonb not null default '[]'::jsonb,   -- suggested bullets [{kind, text, hash}], token form
  overview_built boolean not null default false, -- the bullets have been written at least once
  overview_stale boolean not null default true,  -- filed data or plan changed since the bullets were written
  ident_ct bytea, ident_iv bytea, ident_tag bytea,
  key_version smallint not null default 1,
  map_ct bytea, map_iv bytea, map_tag bytea,     -- this patient's cumulative token map
  mrn_hash text,
  name_hash text,
  scrubbed boolean not null default false,       -- de-identified: ident and maps are gone
  consult_month text not null,                   -- 'YYYY-MM'; the consult date itself is in the identifier blob
  opened_seq bigint not null default nextval('ir_touch_seq')   -- bumped when opened; orders the chat's patient dropdown
);
-- For a database created before shifts and the 'indeterminate' status
alter table ir_patients add column if not exists shift_id bigint references ir_shifts(id) on delete set null;
alter table ir_patients add column if not exists shift_month text;   -- 'YYYY-MM' of the last shift, kept when de-identifying nulls shift_id
-- When the patient was last opened or filed to, encrypted like every other time ({at}); it only
-- decides who is recent enough to be offered as an earlier patient when a shift starts.
alter table ir_patients add column if not exists opened_ct bytea;
alter table ir_patients add column if not exists opened_iv bytea;
alter table ir_patients add column if not exists opened_tag bytea;
alter table ir_patients alter column status set default 'indeterminate';
alter table ir_patients drop constraint if exists ir_patients_status_check;
alter table ir_patients add constraint ir_patients_status_check check (status in ('ready', 'pending', 'indeterminate', 'deferred', 'signed_off'));
create index if not exists ir_patients_shift_idx on ir_patients (shift_id);
create index if not exists ir_patients_opened_idx on ir_patients (opened_seq desc);
create index if not exists ir_patients_mrn_idx on ir_patients (mrn_hash);
create index if not exists ir_patients_name_idx on ir_patients (name_hash);

-- Every paste, as the model received it (token form).
create table if not exists ir_inputs (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  slot text not null,                            -- hp | progress | labs | imaging | prior_ir | exam | other (ir.SLOTS keys)
  text_redacted text not null,
  map_ct bytea, map_iv bytea, map_tag bytea,
  id_counts jsonb not null default '{}'::jsonb,  -- counts by token type only, never matched text
  chars int not null,
  month text not null                            -- 'YYYY-MM'; the filing time is in the encrypted blob
);
create index if not exists ir_inputs_patient_idx on ir_inputs (patient_id, id desc);

-- Status / procedure / date changes over time.
create table if not exists ir_plan_events (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  status text not null,
  procedure_key text,
  day_offset int,                                -- procedure day relative to the day the patient was started, not a calendar date
  via text not null,                             -- paste | status_button | by_hand | carry_over | added | removed
  from_shift_id bigint references ir_shifts(id) on delete set null,   -- carry_over: the shift the patient came from
  month text not null,                           -- 'YYYY-MM'
  at_ct bytea, at_iv bytea, at_tag bytea         -- when it changed, encrypted
);
alter table ir_plan_events add column if not exists from_shift_id bigint references ir_shifts(id) on delete set null;
alter table ir_plan_events add column if not exists from_shift_month text;   -- 'YYYY-MM' of that shift, kept when de-identifying nulls from_shift_id
create index if not exists ir_plan_events_patient_idx on ir_plan_events (patient_id, id desc);

-- Template history. ir_templates stays the live row; each save copies the
-- previous body here so a note version can point at the template it used.
alter table ir_templates add column if not exists version int not null default 1;
create table if not exists ir_template_versions (
  key text not null references ir_templates(key) on delete cascade,
  version int not null,
  name text not null default '',
  body text not null,
  style_rules text not null default '',
  variants jsonb not null default '[]'::jsonb,
  saved_at timestamptz not null default now(),
  primary key (key, version)
);

-- The current text of each output per patient: what the model built, and the
-- resident's edits on top of it (kept until they choose to rebuild).
create table if not exists ir_note_drafts (
  patient_id uuid not null references ir_patients(id) on delete cascade,
  doc_key text not null,                         -- consult | progress | blurb | consent | brief_op | message
  text_redacted text not null,
  generated_redacted text not null default '',   -- as built, before any edit
  to_confirm jsonb not null default '[]'::jsonb, -- token form
  map_ct bytea, map_iv bytea, map_tag bytea,
  edited boolean not null default false,
  stale boolean not null default false,          -- filed data or plan changed since it was built
  template_version int,
  model text,
  primary key (patient_id, doc_key)
);

-- Every note that was copied, in token form.
create table if not exists ir_note_versions (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  doc_key text not null,
  version int not null,
  event text not null,                           -- copied
  template_version int,
  text_redacted text not null,
  map_ct bytea, map_iv bytea, map_tag bytea,
  lines_changed int not null default 0,          -- lines the resident edited before copying
  lines_total int not null default 0,
  month text not null,                           -- 'YYYY-MM'; the copy time is in the encrypted blob
  unique (patient_id, doc_key, version)
);

-- Procedure library. Built-in rows are seeded from ir-reference.json;
-- custom rows are added from the type-ahead. use_count orders suggestions.
create table if not exists ir_procedures (
  key text primary key,
  name text not null,
  short_name text not null,
  bleeding_risk text check (bleeding_risk in ('low', 'high')),   -- null until set for a custom procedure
  suggested_cpt text not null default '',
  default_sedation text not null default 'Moderate',
  abx jsonb not null default '{}'::jsonb,        -- {k: yes|no|cond|na, agent, note}
  consent jsonb not null default '{}'::jsonb,    -- {proc, purpose, benefit, chance, risks, options}
  brief_op jsonb not null default '{}'::jsonb,   -- {findings, post_plan[], recontact_for}
  custom boolean not null default false,
  use_count int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists ir_procedures_use_idx on ir_procedures (use_count desc, short_name);

-- Guideline reference, read-only in the UI. One row per table of rules.
create table if not exists ir_reference (
  key text primary key,                          -- bleeding | antibiotics | fasting
  source text not null,                          -- citation
  body jsonb not null,
  verified_at date,                              -- set by hand once checked against the paper
  updated_at timestamptz not null default now()
);

-- Overview: the resident's own bullets, and feedback on suggested bullets.
create table if not exists ir_overview_notes (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  text_redacted text not null,
  map_ct bytea, map_iv bytea, map_tag bytea,
  sort_order int not null default 0
);
create index if not exists ir_overview_notes_patient_idx on ir_overview_notes (patient_id, sort_order, id);

create table if not exists ir_overview_feedback (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  kind text not null,                            -- red_flag | need | pending
  suggestion_redacted text not null,
  suggestion_hash text not null,                 -- so the same bullet keeps its feedback across regenerations
  rating text check (rating in ('up', 'down')),
  note_redacted text not null default '',        -- stored, never changes the bullet
  read boolean not null default false,           -- "Mark read" hides the bullet
  map_ct bytea, map_iv bytea, map_tag bytea,
  month text not null,                           -- 'YYYY-MM' of the last change; its time is in the encrypted blob
  touched bigint not null default nextval('ir_touch_seq'),   -- newest feedback first
  unique (patient_id, suggestion_hash)
);

-- Case log. patient_id is null for cases added by hand.
create table if not exists ir_case_log (
  id bigint generated always as identity primary key,
  patient_id uuid references ir_patients(id) on delete set null,
  case_month text not null,                      -- 'YYYY-MM'; the case date itself is in the encrypted blob
  procedure_key text,
  procedure_name text not null,
  cpt text not null default '',
  attending text not null default '',
  role text not null default 'First assistant',
  site text not null default '',
  patient_type text not null default 'Adult',
  source text not null default 'manual',         -- manual | from_patient
  went text not null default '',                 -- "How the case went", token form
  learned text not null default '',              -- "What I learned", token form
  map_ct bytea, map_iv bytea, map_tag bytea,
  unique (patient_id)
);

-- IR chat, one thread per patient. Separate from assist_chats/assist_messages.
create table if not exists ir_chat_messages (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content_redacted text not null,
  map_ct bytea, map_iv bytea, map_tag bytea
);
create index if not exists ir_chat_patient_idx on ir_chat_messages (patient_id, id);

alter table ir_shifts enable row level security;
alter table ir_patients enable row level security;
alter table ir_inputs enable row level security;
alter table ir_plan_events enable row level security;
alter table ir_template_versions enable row level security;
alter table ir_note_drafts enable row level security;
alter table ir_note_versions enable row level security;
alter table ir_procedures enable row level security;
alter table ir_reference enable row level security;
alter table ir_overview_notes enable row level security;
alter table ir_overview_feedback enable row level security;
alter table ir_case_log enable row level security;
alter table ir_chat_messages enable row level security;
