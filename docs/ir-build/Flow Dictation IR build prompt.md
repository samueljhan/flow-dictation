# Flow Dictation: split DR and IR, rebuild the IR workspace, add the corner chat

Paste everything below the line into the Flow Dictation session. Attach the three reference files with it:

- `ir-workflow-demo.html`: a working single-file demo of the target behavior. It is the spec for layout, wording and interactions. Open it in a browser and read its script. Do not copy its extraction code: the demo fakes extraction with regexes, the app uses the model.
- `ir-reference.json`: starting data for the guideline reference, the procedure library and the note templates.
- `ir-schema.sql`: the IR tables to create.

---

I want to turn the IR tab into its own workspace, separate from the DR side, and add a small chat box in the bottom right corner of both sides. The attached `ir-workflow-demo.html` shows the target. Treat it as the spec for what the user sees and does. The current IR tab (commit 7394ad5: `ir.js`, `/api/ir/generate`, `/api/ir/revise`, `ir_templates`, session-only sources) is the starting point. Its de-identified pipeline to the model must stay intact, but its session-only posture is ending: from now on everything in the IR workspace is stored.

## Ground rules

1. **IR and DR data are separate.** They are different workflows. IR gets its own tables (`ir_*`), its own routes (`/api/ir/*`), its own chat threads and its own templates. Nothing IR is written to `reports`, `assist_chats`, `assist_messages`, `assist_feedback` or `review_events`, and nothing DR is written to an `ir_*` table. The only shared pieces are login, `scrub.js`, the model clients, `api_calls` cost logging, and user settings.
2. **Nothing identifying reaches a model.** Every IR and chat call goes through the existing outbound redaction (`scrub.newRedaction` / `patternRedact` / `applyReplacementsReversible`, then `restoreRedaction` on the reply), exactly as `/api/ir/generate` does now. Do not write a second scrubber.
3. **Everything IR is stored.** Every paste, every extracted field, every plan change, every generated note version, every template version, every Overview bullet with its rating and note, every chat message, every case. Nothing is session-only and there is no storage flag. De-identification is for what goes to the model, not a reason to skip saving. Remove the "Session only — nothing here is saved" wording from the IR page and update the "NEVER stored" comment above `ir_templates` in `supabase.sql`.
4. **Do not break DR.** Assist, Draft, Final and Review keep their current behavior, with the one exception in section I. `test/scrub.test.js`, `test/ir.test.js` and `test/prelim.test.js` must still pass.
5. **Logging rule stays:** counts by type only, never matched text.

## Investigate first, and report before implementing

1. **Redaction path.** Trace how `/api/ir/generate` redacts the source slots and restores the reply (`server.js` around the `scrub.newRedaction()` call near line 1152, and `ir.buildSourcePayload` / `ir.finalize` / `ir.tokenNotes`). Confirm the same helper can wrap a chat request and a "sort this paste into slots and extract fields" request.
2. **Assist chat.** Confirm how the single conversation works: `MAIN_CHAT_ID`, `GET/POST/DELETE /api/assist/messages`, `POST /api/assist`, and the referenced report (`GET/PUT /api/assist/reference`, `referenceFromReport`). Find the front-end code that renders the transcript and sends a message in `public/index.html` (the "ASSIST PAGE" block), and say whether it can be factored so a second, smaller view can render the same messages.
3. **Recent reports.** Find what `GET /api/reports` returns and how the Assist page currently picks the referenced report, so the mini chat can offer the most recent ones in a dropdown.
4. **Storage.** Read `ir-schema.sql`. It stores text in token form and keeps the identifiers and the token map in one encrypted table (`ir_patient_keys`), so the original text can always be rebuilt and nothing is lost. Tell me what you would change to fit this codebase: how it should sit next to the destructive scrub used for stored report text (`patternScrub` plus the model pass, `scrubbed_at`), and whether app-level AES-GCM with a key from env fits how secrets are handled in this deployment. If keeping one raw copy is simpler and safer than rebuild-from-tokens, say so and propose it.
5. **Page shell.** Find where tabs and pages are switched (`data-page`, `showPage`) and propose the smallest change that gives two tab sets.

Send me this report, then carry on with the build without waiting, unless something in it needs a decision from me.

## Build

### A. DR / IR switch
- A two-button switch (DR | IR) in the header next to the title. DR shows Assist, Draft, Final, Review. IR shows Patients, List, Case log, Workbook. Remove IR from the DR tab row.
- Remember the last side and the last tab on each side per user (existing user settings), and open there on load. Deep links: `#dr-draft`, `#ir-patients`, and so on.
- Settings: IR templates and the IR reference show under an "IR" heading, apart from the DR settings.

### B. Corner chat on the DR side
- A round button fixed in the bottom right corner on Draft, Final, Review, Profile and Settings. It is hidden on Assist. It opens a panel about 370 px wide and up to 520 px tall. See `#chatFab` and `#chatPanel` in the demo for size and styling.
- The panel is a second view of the **same Assist conversation**. It reads `GET /api/assist/messages` and sends through the same `/api/assist` then `/api/assist/messages` path as the Assist page, so everything I asked on Assist shows in the small box, and anything asked in the small box is on Assist when I go back. One source of truth, no new table, no second thread. Free-form questions only: the quick actions and the Generate Report form stay on Assist.
- **Recent-scan dropdown at the top of the panel.** It lists my most recent reports, newest first (about 10, showing study type and time), plus "No report". Picking one calls `PUT /api/assist/reference`, the same as attaching a report on Assist, so the two views stay in step. On Draft or Final with a report open, preselect that report.
- Streaming, errors and the feedback control behave as they do on Assist.

### C. Corner chat on the IR side
- Same button and panel on every IR tab.
- **Patient dropdown at the top**, ordered by most recently opened (`ir_patients.last_opened_at`), each row showing name and status. Picking one switches the thread and opens that patient in the Patients tab. One thread per patient.
- New route `POST /api/ir/chat`. Context sent with each question, all in token form: the open patient's filed data and plan, their Overview bullets and my own notes, the schedule (Ready patients by date), the whole list (one brief summary per patient), the last five pastes across patients, and the guideline reference. Dates go out as day offsets from today so "is she ready for Tuesday" still works. The demo's `chatContext()` shows the shape. Instruction to the model: answer only from the data, say so when it is not there, one to four sentences, plain text.
- Threads are stored in `ir_chat_messages`, one per patient, and reload when I come back.

### D. Patients tab
Layout as in the demo: patient rail on the left, working column, output column.

1. **One paste box.** Anything goes in: H&P, progress notes, labs, imaging, list rows, or the plan typed in a sentence. On "File it": redact, send to the model to (a) choose the slot (`ir.SLOTS` keys), (b) extract fields, (c) read any plan change (status, procedure, date, sedation, attending, consent, reason). Route by MRN: a new MRN starts a patient, a known MRN goes to that patient, no MRN goes to the open patient. After filing, show what was filed, how many identifiers were replaced, the fields that changed, and a collapsible "What the model received".
2. **Status** is one of Ready (green), Pending (yellow), Deferred (red), Signed off (gray), set by the paste or by four buttons. Plus three check marks: Consent obtained, Procedure complete, I scrubbed in.
3. **Procedure field** is a type-ahead, built like the AutoACP5 materials combobox: on focus it shows all procedures ordered by `use_count`, typing filters, arrow keys and Enter work, and an unknown name offers "Add …", which stores it in `ir_procedures` for next time. A custom procedure has no bleeding risk, antibiotic entry or consent wording until those are set, and the Overview says so.
4. **Overview card.** First the brief summary (the same text as the Brief summary output). Then a flat list of bullets written by the model in short complete sentences: red flags, missing information, pending steps, anything worth flagging. Keep it as brief as possible. Below them, my own free-text bullets (add with Enter, edit in place, remove).
   - Each suggested bullet shows a "…" on hover. It opens: Useful, Not useful, a note field, Mark read, Done. The note is stored and never changes the bullet. Mark read hides the bullet, with a "Show N marked read" link to bring them back.
   - Feed recent ratings and notes back into the Overview prompt so bullets I keep marking down stop appearing.
5. **Outputs.** Six tabs: Consult note, Progress note, Brief summary, Consent, Brief op note, Team message, all built from the filed data and the plan through the existing template engine. Single click shows. **Double-click copies** and stores a note version. No Copy or Mark as signed buttons. The text is editable, and edits are kept until I choose to rebuild.
6. **Built-in rules.** No editable rules tab. Bleeding risk, lab thresholds, holds, antibiotic prophylaxis and fasting come from `ir_reference` and `ir_procedures` (seed from `ir-reference.json`) and are used wherever they apply: plan lines, Overview bullets, the team message, the chat. The reference is viewable read-only in the Workbook, with its citations.

### E. List tab
One row per patient, sorted Ready, Pending, Deferred, Signed off, with a status color stripe, a Done marker, the brief summary, and "Copy all summaries".

### F. Case log tab
- Ticking both "Procedure complete" and "I scrubbed in" on a patient adds the case automatically (date, procedure, suggested CPT, attending, role, site, patient type). Unticking removes it unless it has reflections.
- "Add a case by hand" with the same procedure type-ahead.
- Each case has two free-text fields, "How the case went" and "What I learned", saved as I type.
- "Copy as table" for the ACGME log.

### G. Workbook tab (IR only)
Read-only views over the IR tables: Raw inputs, Patients (record numbers, no names), Plan history, Note versions, Feedback, Procedures, Templates (with versions), Guideline reference. This is the data I will use later to improve the templates, the style and the Overview prompt.

### H. Storage (part of every step above, not a later phase)
- Always on. Create the tables in `ensureIrSchema()` from `ir-schema.sql`, adjusted by your findings, and write to them as each feature lands.
- Text columns hold token-form text. Identifiers and the token map live only in `ir_patient_keys`, encrypted by the app, so the original can be rebuilt on my screen and in the Workbook. Nothing is purged automatically.
- **Tokens are unique and stable per patient**, not renumbered per request. Each patient's identifiers get fixed tokens built on the record number, for example `[IR-0007:NAME]`, `[IR-0007:MRN]`, `[IR-0007:LOC]`, `[IR-0007:CONTACT-1]`, `[IR-0007:PHONE-1]`, `[IR-0007:DR-1]`, and dates as day offsets from the consult day, `[IR-0007:D+3]`. The same identifier always maps to the same token in every row for that patient (inputs, facts, note versions, chat, feedback), so stored data can be joined, searched and reused across functions without decrypting anything.
- Because stored text already carries these tokens, send it to the model as it is. Run the existing outbound redaction only on new text, then rewrite its per-request tokens to the patient's stable ones before saving. Extend `TOKEN_RE` and `restoreRedaction` (or add a sibling) to recognize the new token shape, and add tests for it.
- Every function that needs the real value resolves it through the key table at display time: the patient rail and List (name and MRN for pasting into Epic), the consent's phone number, generated notes on screen and on copy, chat answers, and the case log date. Finding a patient from a pasted MRN or a typed name uses the keyed hashes (`mrn_hash`, `name_hash`), not a decrypt of every row.
- Add a manual "De-identify this patient" action in the Workbook that deletes that patient's key row. It is the only thing that removes data, and it asks for confirmation.
- Everything survives a reload and follows my login across devices.
- Bump `ir_templates.version` on every save and copy the old body to `ir_template_versions`.

### I. DR: stop the scheduled scrub of old Assist messages
Nothing on the DR side should be altered or removed on a timer either.
- The only time-based job today is the message-age scrub: `scrubOldMessages()` behind `POST /api/chats/scrub-inactive`, run daily by Cloud Scheduler, which irreversibly rewrites every `assist_messages` row older than `CHAT_SCRUB_IDLE_DAYS`. Turn it off: gate it behind `CHAT_SCRUB_ENABLED` (default off) and have the route answer `{ disabled: true }` with a 200 when off, so the existing scheduler job does not start failing. Tell me the command to pause or delete the scheduler job.
- Keep the function and the manual trigger in place so I can run it on purpose later.
- Update the comment near line 377 of `supabase.sql` and anything in `DECOMMISSION.md` that describes the daily job.
- Messages that were already scrubbed stay as they are. Do not try to restore them.
- Do not change the scrub that runs when a report is finalized, or the outbound redaction on model calls. Confirm in your report that there is no other scheduled delete or scrub on the DR side, and list any you find instead of removing them.

## Tests
- Redaction: a paste with a name, MRN, phone, full date and a "Dr." name produces a model payload containing none of them, and the reply restores correctly. Cover the chat route and the paste route.
- Separation: an IR action writes no row to any DR table, and a DR action writes no row to any `ir_*` table.
- Mirror: a message sent from the DR mini chat is returned by `GET /api/assist/messages`, and the referenced report set from the dropdown is what `/api/assist` uses.
- Procedure ranking: use counts order the suggestions, and a custom procedure persists.
- Persistence: file a paste, copy a note, rate a bullet, send a chat message, reload, and all of it is still there.
- Scheduled scrub: with `CHAT_SCRUB_ENABLED` unset, `POST /api/chats/scrub-inactive` changes no rows and returns `disabled: true`.
- Existing tests still pass.

## Deliver in this order
1. The investigation report.
2. I, then A and B (scheduled scrub off, switch, DR mini chat). Small, and useful on their own.
3. C to G, each one saving its data as it is built.

Tell me what you verified by running it and what you did not.
