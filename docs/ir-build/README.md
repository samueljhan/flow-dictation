# IR workspace: spec and departures

This folder holds the four files the IR workspace was built from, unchanged:

| File | What it is |
| --- | --- |
| `Flow Dictation IR build prompt.md` | The build prompt (sections A to I) |
| `ir-schema.sql` | The proposed storage schema |
| `ir-reference.json` | Guideline reference and procedure library (the app loads the copy at the repo root) |
| `ir-workflow-demo.html` | The interactive demo the UI follows |

The build did not follow these files to the letter. Where the code and the
spec disagree, the code is right, and the difference is one of the following.

## Storage design (decided before the build)

Section H of the prompt and the key design in `ir-schema.sql` were replaced.
There are no stable per-patient tokens (`[IR-0007:NAME]`), no
`ir_patient_keys` table, and `TOKEN_RE` / `restoreRedaction` are not extended.
Instead:

- `ir_patients` holds one copy of the identifiers, AES-256-GCM encrypted with
  `IR_KEY` (`ident_ct` / `ident_iv` / `ident_tag`, `key_version`).
- Free text is stored in the token form the request-time redaction produced,
  with that request's token map encrypted in the same row (`map_ct` /
  `map_iv` / `map_tag`).
- `mrn_hash` and `name_hash` are HMAC-SHA256 under `IR_KEY`.
- Without `IR_KEY` the IR routes answer 503.
- "De-identify this patient" nulls the identifier blob, the hashes and every
  encrypted blob on that patient's rows. The destructive report scrub is never
  called from IR code.

The DDL in force is in `supabase.sql` and mirrored in `ensureIrSchema()` in
`server.js`. `ir-schema.sql` here is kept as the original proposal only.

## Departures from the spec

1. **`scrubbed_in` rename.** The schema's `ir_patients.scrubbed` meant "I
   scrubbed in". That column is `scrubbed_in`; `scrubbed = true` means the
   patient has been de-identified.

2. **`ir_note_drafts` table.** Not in the schema. It holds the current text of
   each output per patient: what the model built, the resident's edits on top,
   and the `edited` / `stale` flags. `ir_note_versions` records copies only.

3. **Attending and site in plaintext.** Attending last names and the case site
   are stored unencrypted in `ir_patients` and `ir_case_log`, following the
   schema's "staff name, not patient data". In free text sent to a model they
   are still redacted like any other name.

4. **Month-year dates.** The schema had `case_date date` and `timestamptz`
   columns on every table. No patient table holds a full date or timestamp in
   plaintext now, only a month (`case_month`, `consult_month`, `month`, as
   `'2026-12'`). The consult date is in the identifier blob; the case date and
   each row's time are in that row's encrypted blob (`{m: map, at, date}`);
   plan events have `at_ct` / `at_iv` / `at_tag`. Ordering uses identity ids
   and the `ir_touch_seq` counter. The case log, "Copy as table" and the
   Workbook show the full date only when the key can decrypt it, and the month
   otherwise (for example after de-identifying). Timestamps that had no use
   were dropped. The configuration tables (`ir_procedures`, `ir_reference`,
   `ir_templates`, `ir_template_versions`) keep theirs: they hold no patient
   data.

5. **`[ID_n]` fallback.** When the redaction model pass is down, the request
   goes to Gemini and the text is stored as a single opaque `[ID_n]` token
   whose original is in the encrypted map. It reads normally on screen and
   nothing is readable at rest, but it is not partial token form.

6. **Manual generation.** The prompt has the Overview and outputs follow the
   data. Here nothing calls a model until the resident presses Generate or
   Regenerate. A filing or plan change marks the Overview and the generated
   outputs stale and shows an "Out of date" badge. The List line falls back to
   the rule-based summary, so it is always current. Edited outputs are left
   alone until "Discard edits and regenerate". The screen says Generate; the
   routes and columns still say build (`rebuild`, `overview_built`).

7. **Old `/api/ir/generate` kept.** The slot-based generator page is gone from
   the UI, but `/api/ir/generate` and `/api/ir/revise` still exist and stay
   stateless.

8. **`ir_reference.verified_at`.** The guideline reference is seeded from
   `ir-reference.json` with `verified_at` null. Settings and the Workbook label
   each entry "not yet checked against the paper" until the date is set by
   hand in the database. The label is the only effect: the rules engine uses
   the reference either way.

## Added after the spec

- **Shifts.** In IR the patient list matters, not the shift, so a shift is
  only what scopes the list. `ir_shifts` is one list; `ir_patients.shift_id`
  says which list a patient is on. The current shift is the newest row (by
  `started_at`, set once when it is created), and a date can have several
  (day into night). The rail, the List, the chat's dropdown and the chat's
  workup list show the current shift's patients only; before the first shift
  they show everyone. There is no "All patients" view: patients on other
  shifts stay in the Workbook and the Case log, and an Add or a paste that
  matches one by MRN moves them onto the current shift.
- **Start New Shift.** The only shift control: one button (DR's `.ghost`
  class and wording) at the top of the rail and in the List header. It opens
  DR's modal component with one choice: continue from the previous list or
  start a new, empty list. The previous list is the current shift's
  patients, or, before the first shift, every patient there is (ready,
  pending and indeterminate ticked; deferred and signed off unticked). Under
  it a collapsed "Earlier patients (n)" group lists patients who are not on
  the current shift and were opened or filed to in the past 14 days, all
  unticked; ticking one carries it over like any other. De-identified
  patients are in neither list and never move. The dialog is skipped only
  when there is no patient at all. Nothing is deleted. No shift line, date
  or Day/Night is shown on the IR pages.
- **Last opened.** `ir_patients.opened_ct/iv/tag` holds the time a patient
  was last opened or filed to, encrypted with `IR_KEY` like every other time
  on a patient row; it only decides who counts as an earlier patient. A row
  from before the column existed falls back to the time of its latest
  filing. De-identifying clears it.
- **Shift date and type.** Recorded automatically, never asked for:
  `shift_date` and `shift_type` (Day from 6 to 18, else Night) come from the
  clock in America/New_York. The date appears only in the Workbook, as a
  plain column.
- **Shift dates are plaintext.** They are operational, not patient data.
  `ir_shifts.shift_date` and `started_at` are the one place a full date is
  stored in the clear, and a patient row points at one through `shift_id`.
  The patient tables themselves still hold no full date. De-identifying a
  patient nulls `shift_id` and each carry-over event's `from_shift_id`,
  keeping `shift_month` / `from_shift_month`, so the patient comes off the
  shift and is found only in the Workbook. A carried-over patient's Overview
  is told so as a day offset, never a date.
- **`indeterminate` status** (white), between pending and deferred, and the
  default for a newly added patient: not sure yet what IR is doing.

## Adding patients and filing (after the spec)

The Patients page has no paste box. Patients and pastes come in through one
dialog (DR's modal), opened from two places.

- **+ Add patient** (top of the rail, beside Start New Shift): Name, MRN and
  a paste, each optional. `POST /api/ir/patients`.
  - A typed MRN, or failing that an MRN found in the paste, that is already
    on file opens that patient, puts them on the current list and files the
    paste to them ("Added to <name>"). Nothing is duplicated. A name alone
    never matches: only an MRN does.
  - Otherwise a new patient starts on the current list as Indeterminate. With
    all three blank it is an empty patient shown by record number. With no
    paste there is no model call.
  - What was typed wins over what the model reads from the paste. For a
    patient already on file, the name and MRN on file win over both, and a
    typed value only fills a blank.
  - A paste that carries a different MRN is filed anyway. The other MRN is
    kept in the encrypted identifier blob (`mrn_notes`) and shown as a note
    on the Status card until dismissed.
- **"…" on a rail card** (DR's row menu), which never selects the card:
  - **File**: just the paste. It goes to that card's patient
    (`POST /api/ir/file` with `patient_id`), whichever patient is open. If
    the paste carries the MRN of a different patient on file, and not this
    one's, nothing is filed and no model is called; the dialog asks "This
    looks like <other name>. File it there instead?" and files to whichever
    the resident picks.
  - **Remove patient**: after a confirm, clears `shift_id` and records a plan
    event (`via = 'removed'`). Nothing is deleted. The patient stays in the
    Workbook and the Case log, is offered under "Earlier patients" by Start
    New Shift, and returns when an Add or a paste matches their MRN. Before
    the first shift the list is "everyone", so the first removal starts that
    list: every other patient that is not de-identified moves onto it.
    De-identify is unchanged and stays in the Workbook.
- **Known identifiers.** The typed name and MRN go only into the encrypted
  identifier blob and the `mrn_hash` / `name_hash` columns. They, and the
  name and MRN on file for the patient (and for any patient whose MRN appears
  in the paste), are handed to the redaction step as known identifiers
  (`scrub.knownRedact`). They are tokenized first, before the pattern pass
  and before the redaction model pass, so they reach no model and no log
  whether or not either pass would have found them. A name is matched whole
  and word by word in any letter case, so a patient called Will or May has
  the ordinary words "will" and "may" tokenized in their own pastes too. The
  screen is unaffected (tokens are restored); the model reads a token there.
- **Empty list.** One line, "No patients yet. Add one to start.", with the
  button.
- **No schema change.** `ir_plan_events.via` is free text and gained the
  values `added` and `removed`.

## Smaller differences

- In chat the model sees day offsets ("D+3"), never dates. The stored answer
  keeps a date token, not the offset.
- Picking a patient in the chat dropdown opens them for the Patients tab but
  does not switch tabs.
- A stored time is the server's clock; the plaintext month comes from the
  resident's local date sent with the request.

## Schema changes on an existing database

`ensureIrSchema()` uses `create table if not exists`, so it does not alter
tables that already exist. The month-year change edited the table definitions
in place. A database that ran an earlier commit of this branch needs its
`ir_*` workspace tables dropped (not `ir_templates`) before the first start.
Production has never run this branch.
