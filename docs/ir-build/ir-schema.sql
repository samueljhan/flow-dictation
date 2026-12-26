-- ============================================================
-- IR workspace storage. Everything in the IR workspace is stored.
-- Not yet run against a database.
-- Mirror it in ensureIrSchema() in server.js, idempotent both ways,
-- the same way ensureChatSchema() mirrors the chat tables.
--
-- Rules this schema is built around:
--   1. IR and DR data never share a table. Everything here is ir_*.
--      The DR tables (reports, assist_*, review_events, ...) are untouched.
--   2. Text columns hold TOKEN-FORM text only. No raw names, MRNs, phone
--      numbers or full dates in any *_redacted column or in facts.
--      Tokens are unique and stable per patient, built on the record number:
--        [IR-0007:NAME] [IR-0007:MRN] [IR-0007:LOC] [IR-0007:CONTACT-1]
--        [IR-0007:PHONE-1] [IR-0007:DR-1] and dates as day offsets from the
--        consult day, [IR-0007:D+3].
--      The same identifier maps to the same token in every row for that
--      patient, so rows can be joined, searched and reused across functions.
--   3. The only place identifiers live is ir_patient_keys, encrypted by
--      the app (AES-256-GCM, key from env IR_KEY) before insert. With the
--      key row present the original text can always be rebuilt, so nothing
--      is lost. Deleting that row is what turns a patient's stored data
--      into de-identified data, and it only happens by a manual action.
--   4. Storage is always on. There is no flag and no automatic purge.
-- ============================================================

create table if not exists ir_patients (
  id uuid primary key default gen_random_uuid(),
  record_no text unique not null,                -- 'IR-0001', shown in the workbook instead of a name
  status text not null default 'pending' check (status in ('ready', 'pending', 'deferred', 'signed_off')),
  outpatient boolean not null default false,     -- signed off with an outpatient plan
  procedure_key text,                            -- ir_procedures.key
  sedation text,
  attending text,                                -- staff name, not patient data
  plan_comment_redacted text not null default '',
  consented boolean not null default false,
  complete boolean not null default false,       -- "Procedure complete"
  scrubbed boolean not null default false,       -- "I scrubbed in"
  service text,
  facts jsonb not null default '{}'::jsonb,      -- extracted fields in token form (labs, meds, exam, imaging, hpi...)
  last_opened_at timestamptz not null default now(),   -- orders the chat's patient dropdown
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ir_patients_opened_idx on ir_patients (last_opened_at desc);
alter table ir_patients enable row level security;

-- The key table. One row per patient, encrypted blob holding
-- { consult_day, token_map: { '[IR-0007:NAME]': '...', '[IR-0007:MRN]': '...', ... } }.
-- consult_day anchors the day-offset date tokens.
create table if not exists ir_patient_keys (
  patient_id uuid primary key references ir_patients(id) on delete cascade,
  ciphertext bytea not null,
  iv bytea not null,
  tag bytea not null,
  mrn_hash text,                                 -- HMAC of the MRN, so a pasted MRN can find its patient without decrypting every row
  name_hash text                                 -- HMAC of the normalized last name, for search by name
);
create index if not exists ir_patient_keys_mrn_idx on ir_patient_keys (mrn_hash);
create index if not exists ir_patient_keys_name_idx on ir_patient_keys (name_hash);
alter table ir_patient_keys enable row level security;

-- Every paste, as received by the model (token form).
create table if not exists ir_inputs (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  slot text not null,                            -- hp | progress | labs | imaging | prior_ir | exam | other (ir.SLOTS keys)
  text_redacted text not null,
  id_counts jsonb not null default '{}'::jsonb,  -- counts by token type only, never matched text
  chars int not null,
  created_at timestamptz not null default now()
);
create index if not exists ir_inputs_patient_idx on ir_inputs (patient_id, created_at desc);
alter table ir_inputs enable row level security;

-- Status / procedure / date changes over time.
create table if not exists ir_plan_events (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  status text not null,
  procedure_key text,
  day_offset int,                                -- procedure day relative to the consult day, not a calendar date
  via text not null,                             -- paste | status_button | by_hand
  created_at timestamptz not null default now()
);
alter table ir_plan_events enable row level security;

-- Template history. ir_templates stays the live row; each save copies the
-- previous body here so a note version can point at the template it used.
alter table ir_templates add column if not exists version int not null default 1;
create table if not exists ir_template_versions (
  key text not null references ir_templates(key) on delete cascade,
  version int not null,
  body text not null,
  style_rules text not null default '',
  variants jsonb not null default '[]'::jsonb,
  saved_at timestamptz not null default now(),
  primary key (key, version)
);
alter table ir_template_versions enable row level security;

-- Every generated note that was copied, in token form.
create table if not exists ir_note_versions (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  doc_key text not null,                         -- consult | progress | summary | consent | brief_op | message ...
  version int not null,
  event text not null,                           -- copied | revised
  template_version int,
  text_redacted text not null,
  lines_changed int not null default 0,          -- lines the user edited before copying
  lines_total int not null default 0,
  created_at timestamptz not null default now(),
  unique (patient_id, doc_key, version)
);
alter table ir_note_versions enable row level security;

-- Procedure library. Built-in rows are seeded from ir-reference.json;
-- custom rows are added from the type-ahead. use_count orders suggestions.
create table if not exists ir_procedures (
  key text primary key,
  name text not null,
  short_name text not null,
  bleeding_risk text check (bleeding_risk in ('low', 'high')),   -- null until set for a custom procedure
  suggested_cpt text not null default '',
  default_sedation text not null default 'Moderate',
  abx jsonb not null default '{}'::jsonb,
  consent jsonb not null default '{}'::jsonb,
  brief_op jsonb not null default '{}'::jsonb,   -- findings stock text, post-procedure plan, recontact line
  custom boolean not null default false,
  use_count int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists ir_procedures_use_idx on ir_procedures (use_count desc, short_name);
alter table ir_procedures enable row level security;

-- Guideline reference, read-only in the UI. One row per table of rules.
create table if not exists ir_reference (
  key text primary key,                          -- bleeding | antibiotics | fasting
  source text not null,                          -- citation
  body jsonb not null,
  verified_at date,                              -- set by hand once checked against the paper
  updated_at timestamptz not null default now()
);
alter table ir_reference enable row level security;

-- Overview: the user's own bullets, and feedback on suggested bullets.
create table if not exists ir_overview_notes (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  text_redacted text not null,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);
alter table ir_overview_notes enable row level security;

create table if not exists ir_overview_feedback (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  kind text not null,                            -- red_flag | need | pending
  suggestion_redacted text not null,
  suggestion_hash text not null,                 -- so the same bullet keeps its feedback across regenerations
  rating text check (rating in ('up', 'down')),
  note_redacted text not null default '',
  read boolean not null default false,           -- "Mark read" hides the bullet
  updated_at timestamptz not null default now(),
  unique (patient_id, suggestion_hash)
);
alter table ir_overview_feedback enable row level security;

-- Case log. patient_id is null for cases added by hand.
create table if not exists ir_case_log (
  id bigint generated always as identity primary key,
  patient_id uuid references ir_patients(id) on delete set null,
  case_date date not null,
  procedure_key text,
  procedure_name text not null,
  cpt text not null default '',
  attending text not null default '',
  role text not null default 'First assistant',
  site text not null default '',
  patient_type text not null default 'Adult',
  source text not null default 'manual',         -- manual | from_patient
  went text not null default '',                 -- "How the case went". Reflections must not contain identifiers; run patternScrub on save.
  learned text not null default '',              -- "What I learned"
  created_at timestamptz not null default now(),
  unique (patient_id)
);
alter table ir_case_log enable row level security;

-- IR chat, one thread per patient. Separate from assist_chats/assist_messages.
create table if not exists ir_chat_messages (
  id bigint generated always as identity primary key,
  patient_id uuid not null references ir_patients(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content_redacted text not null,
  created_at timestamptz not null default now()
);
create index if not exists ir_chat_patient_idx on ir_chat_messages (patient_id, created_at);
alter table ir_chat_messages enable row level security;
