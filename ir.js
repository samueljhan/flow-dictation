// IR — interventional radiology documentation. ONE note engine: a document
// type is a template RECORD (name, section order with stock phrases, style
// rules, optional procedure variants) stored in the ir_templates table and
// edited from Settings; DEFAULT_TEMPLATES below is only the seed. Adding a
// document type (Phase 2: consent wording, readiness checklist, case log) is
// a new record plus, at most, a new output post-processor — not a new route.
//
// Like prelim.js, this module holds everything that can be tested without a
// server: prompt assembly, the source payload, the output parser, and the
// RESTORE STEP, which is where the rules a model cannot be trusted with are
// enforced on tokens:
//   - a date token whose original has no year renders as *** (+ TO CONFIRM)
//   - a name token in an attending slot renders as "Dr. ***" unless the
//     resident's instruction named that person
//   - two MRN tokens in the sources are always a DISCREPANCY, with the real
//     values and the sections they came from
// server.js owns the plumbing (redaction model pass, provider call, ledger)
// and injects it into run().
//
// PATIENT DATA: source text and notes are identified patient information.
// Nothing in this module logs, stores, or returns text anywhere but to the
// caller, and the caller (the /api/ir routes) writes only token counts to
// api_calls. No save action exists in Phase 1 by design.

const scrub = require('./scrub');

// ---- Source slots ----
// The header is what the model sees ("=== H&P ==="), so it knows where each
// fact came from and can name the section in DISCREPANCIES / TO CONFIRM.
const SLOTS = [
  { key: 'hp', label: 'H&P', header: 'H&P' },
  { key: 'progress', label: 'Progress notes', header: 'PROGRESS NOTES' },
  { key: 'labs', label: 'Labs', header: 'LABS' },
  { key: 'imaging', label: 'Imaging reports', header: 'IMAGING' },
  { key: 'prior_ir', label: 'Prior IR notes', header: 'PRIOR IR NOTES' },
  { key: 'exam', label: 'My exam/dictation', header: 'MY EXAM' },
  { key: 'other', label: 'Other', header: 'OTHER', optional: true }
];
const SLOT_BY_KEY = Object.fromEntries(SLOTS.map(s => [s.key, s]));
const MAX_SLOT_CHARS = 60000;
const MAX_TOTAL_CHARS = 200000;
const MAX_INSTRUCTION_CHARS = 2000;
const MAX_NOTE_CHARS = 40000;

// The generation prompt, as specified. The template record is appended.
const IR_SYSTEM = `You draft interventional radiology documentation for a resident. The source is divided into labeled sections (H&P, PROGRESS NOTES, LABS, IMAGING, PRIOR IR NOTES, MY EXAM, OTHER); use only facts in those sections and the resident's instruction, and when facts conflict across sections, report the conflict with its sources. Bracketed tokens such as [NAME_1] or [DATE_2] are redacted identifiers: copy them verbatim where the template needs that value, never alter, invent, or comment on them. Never invent exam findings, lab values, device details, dates, names, or attending names. Where a required value is missing, write ***. The attending is always 'Dr. ***' unless the instruction names one. Follow the template's section order and stock phrases exactly. Be brief: one-sentence HPI ending in the IR ask, short plan bullets, no filler. Return three sections labeled NOTE, TO CONFIRM, and DISCREPANCIES. NOTE is plain text with no markdown. TO CONFIRM lists each *** and each assumption, and names any source section that was empty but needed. DISCREPANCIES lists conflicting facts across sources with their section names — including two different tokens appearing for the same role (two MRN tokens, two dates for the same event) — or 'None'.`;

// How the three parts are delimited, so the server can split them exactly.
const OUTPUT_FORMAT = `

OUTPUT FORMAT — exactly these three marker lines, each alone on its own line, in this order, and nothing before the first:
===NOTE===
<the note>
===TO CONFIRM===
<one item per line, each starting with "- "; or the single word None>
===DISCREPANCIES===
<one item per line, each starting with "- ", in the form "Fact: value in SECTION, other value in SECTION"; or the single word None>
Write *** exactly as three asterisks. Do not wrap anything in markdown or code fences.`;

const REVISE_ADDENDUM = `

REVISION MODE: you are given the CURRENT NOTE and a REVISION INSTRUCTION instead of source sections. Apply the instruction and return the COMPLETE revised note under NOTE — never a fragment or a description of the change. Change only what the instruction calls for; keep every other line, token and *** exactly as it is. A value the instruction supplies may replace a ***. TO CONFIRM lists every *** that remains and any assumption you made. Under DISCREPANCIES write None — the source sections are not available on a revision.`;

// ---- Seed templates (user-editable records after seeding) ----
const DEFAULT_TEMPLATES = [
  {
    key: 'consult', name: 'Consult note', sort_order: 1,
    body: `Reason For Referral: <the IR ask, a few words>

CC: <chief complaint, a few words>

HPI: <ONE sentence: age, key history, admission reason, relevant course, ending in the IR ask>

ROS: <one line: "Negative except as noted in HPI." or "Unable to obtain.">

PE:
General: <one phrase>
HEENT: <one phrase>
Heart: <one phrase>
Lungs: <one phrase>
Abdomen: <one phrase>
Extremities: <one phrase>

Labs: <pertinent values only>

Imaging: All relative imaging reviewed. Pertinent imaging findings include: <findings>

Assessment: <one or two sentences>

Plan:
- <short bullets>

Sedation:
Intended level of sedation: <level>
Mallampati: <class>
ASA: <class>
NPO status: <status>
Pre-sedation assessment: <one line>

Case was discussed with Dr. ***.`,
    style_rules: `- Omit the entire Sedation block when no procedure is planned.
- PE lines come only from MY EXAM or documented exam findings in the sources; an exam element nobody documented is ***.
- Labs come only from the LABS section or values quoted in other sections.
- Every Sedation field is *** unless the sources or the instruction state it; never write an assessment nobody documented.`,
    variants: []
  },
  {
    key: 'progress', name: 'Progress note', sort_order: 2,
    body: `Subjective: <one line naming the procedure and its date>

Objective:
Vitals: <only if given; otherwise omit this line>
Exam: <short, focused on the device or access site>

Assessment/Plan: <one or two sentences>
- <short bullets>
- <when to contact VIR>

<signature block: "***, PGY-***" then "Vascular and Interventional Radiology">`,
    style_rules: `- The exam is focused on the device or access site named by PROCEDURE CONTEXT; do not add a general exam.
- Always end the bullets with when to contact VIR.`,
    variants: [
      { key: 'g_tube', label: 'G tube check', focus: 'Exam: tube site, external bumper/marking position, leakage or skin changes, whether the tube flushes. Plan: tube use and site care.' },
      { key: 'drain', label: 'Drain or cholecystostomy check', focus: 'Exam: drain site, output volume and character over the stated interval, flushing, securement. Plan: drain management and criteria for imaging or removal.' },
      { key: 'nephrostomy', label: 'Nephrostomy check', focus: 'Exam: tube site, urine output and character, flank tenderness, securement. Plan: tube management and exchange interval.' },
      { key: 'access_site', label: 'Groin/access site check', focus: 'Exam: access site for hematoma, bleeding or bruit, distal pulses, limb perfusion. Plan: activity and site precautions.' },
      { key: 'post_embo', label: 'Post-embolization', focus: 'Subjective: pain, nausea, fever (post-embolization syndrome). Exam: access site and the embolized territory. Plan: symptom control and follow-up.' },
      { key: 'generic', label: 'Generic', focus: 'Exam focused on whatever device or access site the sources describe.' }
    ]
  },
  {
    key: 'brief_op', name: 'Brief op note', sort_order: 3,
    body: `VIR BRIEF OP NOTE

PROCEDURE DATE: <date>
PROCEDURE NAME: <name>
PRE-PROCEDURE DIAGNOSIS: <diagnosis>
POST-PROCEDURE DIAGNOSIS: Unchanged from Pre-Procedural Diagnosis
TRAINEE(S): ***
ATTENDING(S): Dr. ***
COMPLICATION(S): None immediate
ESTIMATED BLOOD LOSS: Minimal
SPECIMEN REMOVED: N/A
FINDINGS: <short; numbered steps for angiography>
PLAN:
- <short dash lines>

Electronically signed by: `,
    style_rules: `- Keep the labeled lines in exactly this order, labels in capitals.
- The stock values (Unchanged from Pre-Procedural Diagnosis, None immediate, Minimal, N/A) stand unless the sources state otherwise.
- TRAINEE(S) is *** unless the instruction names the trainee.`,
    variants: []
  },
  {
    key: 'op_note', name: 'Op note dictation', sort_order: 4,
    body: `Procedure: <name>
Date: <date>

Personnel:
Attending: Dr. ***
Trainee(s): ***

Diagnoses:
Pre-procedure: <diagnosis>
Post-procedure: <diagnosis>

Indication: <one or two sentences>

Complications: <as stated; "None immediate" if stated as none>

Impression: <short numbered lines>

Plan:
- <short bullets>

Procedure Details:
Consent: <as described>
Preparation: <as described>
Anesthesia/Sedation: <agents and level; sedation time>
Access: <site, technique, guidance>
Imaging findings: <as described>
Intervention: <as described, in order>
Devices: <each device with size and lot number>
Closure: <as described>
Contrast: <agent and volume>
Radiation dose: <fluoroscopy time and dose values>
Specimens: <as described>
Estimated blood loss: <as described>`,
    style_rules: `- This is a full structured procedure report built from the resident's description of the case (MY EXAM is the dictation).
- Device size, lot number, sedation time, contrast volume and radiation dose values are NEVER guessed: any that the dictation does not state is ***.
- Write the procedure details as complete sentences in the order things were done.
- Describe only steps the dictation states. A step it does not mention (consent, preparation, closure, dressing) is ***, not a typical description.`,
    variants: []
  },
  {
    key: 'summary', name: 'Short summary', sort_order: 5,
    body: `ONE-LINER:
<one sentence for presenting to the attending: age/sex, key history, admission reason, the IR ask>

LIST:
Name: *** | MRN: *** | <age/sex> | <key history> | Ask: <the ask> | Labs: <key labs> | Plan: <plan> | Needs: <what is still needed>`,
    style_rules: `- Name and MRN stay as *** placeholders in the list blurb (they are filled in by hand in the team spreadsheet) — do not copy name or MRN tokens there and do not list those two under TO CONFIRM.
- The list blurb is a single line.
- The output is exactly two parts, ONE-LINER and LIST. This is a summary of the sources, not a consult note: no exam, no plan of your own — Plan is only what the sources or the instruction state, otherwise ***.`,
    variants: []
  }
];
// ---- IR workspace outputs (built from a patient's filed data and plan) ----
// Seeded beside DEFAULT_TEMPLATES and edited the same way; kept as their own
// list because these three only make sense with a patient's FILED DATA AND
// PLAN section, which the slot-based generator does not have.
const WORKSPACE_TEMPLATES = [
  {
    key: 'blurb', name: 'Brief summary', sort_order: 6,
    body: `<Last, First> <MRN> (<location>) — <age> yo <M or F> w/ <key history and the admission reason, abbreviated>. <key labs with their dates>. <"On " + blood thinners + "." — omit when none> Plan: <the SHORT PLAN line>`,
    style_rules: `- One paragraph on a single line, no line breaks, no labels.
- The MRN comes right after the name (it is pasted into Epic).
- "Plan:" is followed by the SHORT PLAN line from FILED DATA AND PLAN, word for word.
- Leave out any part the data does not have rather than writing ***, except the name, MRN and plan.`,
    variants: []
  },
  {
    key: 'consent', name: 'Consent', sort_order: 7,
    body: `Procedure: <consent wording: procedure>

Purpose: <consent wording: purpose>

Benefit: <consent wording: benefit>

Chance of meeting goal(s): <consent wording: chance>

Performed by: Dr. ***

Other risks: <consent wording: other risks>

Other options: <consent wording: other options>

Limitations: NONE

Signature: <the patient's name, or the consent contact's name when the patient cannot consent>
Relationship: <Self, or the consent contact's relationship>
Number I called: <the consent contact's phone number — omit this line when the patient signs>
Witness: ***`,
    style_rules: `- Procedure, Purpose, Benefit, Chance, Other risks and Other options are the PROCEDURE LIBRARY ENTRY's consent wording, word for word, so a remade consent reads the same. With no library entry, each is ***.
- Keep it broad; plain-language risks.
- "Performed by" names the attending only when the instruction gives one.
- When no procedure is planned (status Deferred or Signed off), put "(No procedure is planned.)" on a line of its own above "Procedure:".`,
    variants: []
  },
  {
    key: 'message', name: 'Team message', sort_order: 8,
    body: `<Two to four sentences to the primary team, as one paragraph: "Hi, this is IR regarding <patient name> (MRN <MRN>)."; the plan; what we need from the team (NPO, labs to order, medications to hold or continue); when to call us back. End with "The note is in. Thank you.">`,
    style_rules: `- Two to four sentences, one paragraph, plain text.
- What we need from the team comes from the PLAN LINES: say them as requests, do not add any.
- Deferred: say we are holding off and when to re-contact IR. Signed off: say so.`,
    variants: []
  }
];
const DEFAULT_BY_KEY = Object.fromEntries([...DEFAULT_TEMPLATES, ...WORKSPACE_TEMPLATES].map(t => [t.key, t]));
const DOC_KEY_RE = /^[a-z][a-z0-9_]{1,30}$/;

// ---- Prompt assembly ----

// When the IR workspace builds a note it adds one more section to the source
// payload; this tells the model what it is.
const CONTEXT_ADDENDUM = `

FILED DATA AND PLAN: a section with that header holds what has already been filed for this patient — identity, the structured fields extracted from the sources, the current plan — plus text computed from the built-in guideline rules. Treat it as the most current statement of the plan. PLAN LINES there are the plan bullets: use them word for word, in order, and add none of your own. A PROCEDURE LIBRARY ENTRY there is stock wording: use it word for word where the template calls for it. Where FILED DATA AND PLAN and an older source disagree about the plan, the plan in FILED DATA AND PLAN stands and is not a discrepancy.`;

function buildSystem(template, variant, { revise = false, context = false } = {}) {
  let s = IR_SYSTEM + `\n\nTEMPLATE — ${template.name}. Text in <angle brackets> describes what goes there and is replaced; everything else is fixed stock text to reproduce exactly. The NOTE consists of this template's lines and labels, in this order, and nothing else — no extra sections, headings or sign-offs:\n\n${template.body}`;
  if (template.style_rules && template.style_rules.trim()) {
    s += `\n\nSTYLE RULES for this document:\n${template.style_rules.trim()}`;
  }
  if (variant) s += `\n\nPROCEDURE CONTEXT — ${variant.label}${variant.focus ? ': ' + variant.focus : ''}`;
  return s + (context ? CONTEXT_ADDENDUM : '') + OUTPUT_FORMAT + (revise ? REVISE_ADDENDUM : '');
}

// Request body → ordered, non-empty source entries. Unknown slots and empty
// slots are dropped; several pastes in one slot are numbered.
function normalizeSources(sources) {
  const kept = [];
  for (const s of Array.isArray(sources) ? sources : []) {
    if (!s || !SLOT_BY_KEY[s.slot] || typeof s.text !== 'string') continue;
    const text = s.text.replace(/\r\n?/g, '\n').trim().slice(0, MAX_SLOT_CHARS);
    if (text) kept.push({ slot: s.slot, text });
  }
  const order = SLOTS.map(s => s.key);
  kept.sort((a, b) => order.indexOf(a.slot) - order.indexOf(b.slot));   // stable
  const totals = {};
  for (const e of kept) totals[e.slot] = (totals[e.slot] || 0) + 1;
  const seen = {};
  return kept.map((e, i) => {
    seen[e.slot] = (seen[e.slot] || 0) + 1;
    const base = SLOT_BY_KEY[e.slot].header;
    return {
      id: 's' + i, slot: e.slot, section: base,
      header: totals[e.slot] > 1 ? `${base} (${seen[e.slot]} of ${totals[e.slot]})` : base,
      text: e.text
    };
  });
}

const emptySections = entries =>
  SLOTS.filter(s => !s.optional && !entries.some(e => e.slot === s.key)).map(s => s.header);

// ---- Dates ----
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const month = w => MONTHS[String(w).slice(0, 3).toLowerCase()] || null;
const fullYear = y => { const n = Number(y); return String(y).length <= 2 ? (n < 70 ? 2000 + n : 1900 + n) : n; };

// 'YYYY-MM-DD' for a complete date in any of the shapes redaction tokenizes;
// null for anything else (a bare year, a year-less date, free text).
function dateKey(s) {
  const t = String(s).trim();
  let m;
  const out = (y, mo, d) => (mo >= 1 && mo <= 12 && d >= 1 && d <= 31)
    ? `${fullYear(y)}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t))) return out(m[1], +m[2], +m[3]);
  if ((m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/.exec(t))) return out(m[3], +m[1], +m[2]);
  if ((m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(t)) && month(m[1])) return out(m[3], month(m[1]), +m[2]);
  if ((m = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/.exec(t)) && month(m[2])) return out(m[3], month(m[2]), +m[1]);
  return null;
}

// Does this date string carry a year? A complete date, a four-digit year
// anywhere in it, or a numeric date with three parts (3/14/26).
function hasYear(s) {
  const t = String(s);
  return !!dateKey(t) || /\b(?:19|20)\d{2}\b/.test(t) || /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/.test(t);
}

// The same calendar date written two ways gets two tokens, which the model
// would report as a conflict. Tell it which tokens are the same date —
// derived server-side from the map; nothing about the date itself leaves.
function tokenNotes(map) {
  const byDate = {};
  for (const [token, value] of Object.entries(map || {})) {
    if (!token.startsWith('[DATE_')) continue;
    const k = dateKey(value);
    if (k) (byDate[k] = byDate[k] || []).push(token);
  }
  const lines = Object.values(byDate).filter(g => g.length > 1)
    .map(g => `- ${g.join(' and ')} are the SAME calendar date written in different formats — not a discrepancy; use either.`);
  return lines.length ? `TOKEN NOTES (from the de-identification step):\n${lines.join('\n')}` : '';
}

// ---- Payloads (built from REDACTED texts) ----

function buildSourcePayload({ entries, texts, instruction, map, context }) {
  const parts = entries.map(e => `=== ${e.header} ===\n${texts[e.id]}`);
  const empty = emptySections(entries);
  if (empty.length) parts.push(`EMPTY SECTIONS (nothing was pasted for these): ${empty.join(', ')}`);
  if (context) parts.push(`=== FILED DATA AND PLAN ===\n${context}`);
  const notes = tokenNotes(map);
  if (notes) parts.push(notes);
  parts.push(`RESIDENT'S INSTRUCTION: ${instruction && instruction.trim() ? instruction.trim() : '(none)'}`);
  return parts.join('\n\n');
}

function buildRevisePayload({ note, instruction }) {
  return `=== CURRENT NOTE ===\n${note}\n\nREVISION INSTRUCTION: ${instruction.trim()}`;
}

// ---- Output parsing ----

const MARKER = /^[ \t]*(?:[#*=\-\s]*)(NOTE|TO CONFIRM|DISCREPANCIES)(?:[=*\-\s]*):?[ \t]*$/i;

const listItems = text => {
  const items = String(text || '').split('\n')
    .map(l => l.replace(/^\s*(?:[-•*]|\d+[.)])\s+/, '').trim())
    .filter(Boolean);
  return (items.length === 1 && /^none\.?$/i.test(items[0])) ? [] : items;
};

// Model answer → { note, toConfirm[], discrepancies[] } (still redacted).
// The marker lines are the contract; a bare "NOTE:" heading is tolerated.
// An answer with no NOTE marker is treated as the note alone.
function parseOutput(raw) {
  let text = String(raw || '').replace(/\r\n?/g, '\n').trim();
  text = text.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
  const buckets = { 'NOTE': [], 'TO CONFIRM': [], 'DISCREPANCIES': [] };
  let cur = null;
  let sawMarker = false;
  for (const line of text.split('\n')) {
    const m = MARKER.exec(line);
    // Only accept markers in order, so a note line reading "NOTE" can't reset the parse
    if (m) {
      const name = m[1].toUpperCase();
      const order = ['NOTE', 'TO CONFIRM', 'DISCREPANCIES'];
      if (cur === null ? true : order.indexOf(name) > order.indexOf(cur)) { cur = name; sawMarker = true; continue; }
    }
    if (cur) buckets[cur].push(line);
  }
  if (!sawMarker || !buckets.NOTE.join('').trim()) {
    return { note: stripMarkdown(text), toConfirm: [], discrepancies: [], unstructured: true };
  }
  return {
    note: stripMarkdown(buckets.NOTE.join('\n').trim()),
    toConfirm: listItems(buckets['TO CONFIRM'].join('\n')),
    discrepancies: listItems(buckets['DISCREPANCIES'].join('\n'))
  };
}

// The note is pasted into Epic as plain text. *** is content (F2 jumps to
// it), so it is shielded while bold/heading markup is removed.
function stripMarkdown(note) {
  const HOLD = '\u0000';
  return String(note)
    .replace(/\*{3,}/g, m => (m.length === 3 ? HOLD : m))
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(new RegExp(HOLD, 'g'), '***');
}

// ---- Restore step ----

const TOKEN = () => new RegExp(scrub.TOKEN_RE.source, 'g');
const tokensIn = text => new Set(String(text || '').match(TOKEN()) || []);
// Anything still shaped like a redaction placeholder after restoration: an
// indexed token the map does not hold, or a bare one ([DATE], [PATIENT NAME])
const LEFTOVER_TOKEN = /\[(?:(?:PATIENT |PHYSICIAN )?NAME|DATE|AGE(?: 90\+)?|MRN|PHONE|SSN|ACCESSION|LOCATION|EMAIL|ID)(?:_\d+)?\]/g;

// Lines that name the attending: "ATTENDING(S): …", "Attending: …", and the
// "discussed with Dr. …" sign-off.
const ATTENDING_LABEL = /^([ \t]*ATTENDING(?:\(S\)|S)?(?:[ \t]+PHYSICIAN)?[ \t]*:[ \t]*)(.*)$/i;
// "discussed with <a physician>": a titled name/token/***, or a bare token
// (whether that token is a physician is decided from the map — "discussed
// with [NAME_3]" may be the patient's daughter and is left alone).
const DISCUSSED_WITH = /([Dd]iscussed with[ \t]+)(?:((?:Dr\.?|Doctor)[ \t]+)(\[NAME_\d+\]|\*\*\*|[A-Z][\w'’-]*(?:[ \t]+[A-Z][\w'’-]+){0,2})|(\[NAME_\d+\]))/;
const TITLED = v => /^(?:Dr\.?|Doctor)\b/i.test(String(v || ''));

// Attending rule, applied to the REDACTED note. A name may stand in an
// attending slot only if the resident's instruction supplied it: the name's
// token appears in the redacted instruction (or, for a revision, already sat
// in an attending slot of the note the resident sent back), or — for a name
// redaction left as plain text — the words appear in the instruction itself.
// Anything else becomes "Dr. ***". Returns the note and whether it changed.
function enforceAttending(note, { allowedTokens, instructionText, map }) {
  const instr = String(instructionText || '').toLowerCase();
  const allowed = value => {
    const v = value.trim();
    if (!v || v.replace(/^(?:Dr\.?|Doctor)\s+/i, '').startsWith('***')) return true;
    const toks = [...tokensIn(v)];
    if (toks.length) return toks.every(t => allowedTokens.has(t));
    const name = v.replace(/^(?:Dr\.?|Doctor)\s+/i, '').replace(/[.,;]+$/, '').trim().toLowerCase();
    return !!name && instr.includes(name);
  };
  let changed = false;
  const lines = String(note).split('\n').map(line => {
    const m = ATTENDING_LABEL.exec(line);
    if (m) {
      if (allowed(m[2])) return line;
      changed = true;
      return m[1] + 'Dr. ***';
    }
    return line.replace(DISCUSSED_WITH, (all, lead, title, who, bare) => {
      if (bare && !TITLED((map || {})[bare])) return all;      // not a physician
      if (allowed(bare || title + who)) return all;
      changed = true;
      return lead + 'Dr. ***';
    });
  });
  return { note: lines.join('\n'), changed };
}

// Attending-slot tokens of a note the resident already holds (revision): the
// resident put or kept them there, so they stay allowed.
function attendingTokens(redactedNote) {
  const out = new Set();
  for (const line of String(redactedNote || '').split('\n')) {
    const m = ATTENDING_LABEL.exec(line);
    if (m) tokensIn(m[2]).forEach(t => out.add(t));
    const d = DISCUSSED_WITH.exec(line);
    if (d) tokensIn(d[3] || d[4]).forEach(t => out.add(t));
  }
  return out;
}

// A redaction token for "Dr. Smith" holds the title too, so "Dr. [NAME_1]"
// would restore as "Dr. Dr. Smith" — drop the duplicate title first.
function dedupeTitles(text, map) {
  return String(text).replace(/\b(?:Dr\.?|Doctor)[ \t]+(\[NAME_\d+\])/g,
    (all, tok) => (/^(?:Dr\.?|Doctor)\b/i.test(String((map || {})[tok] || '')) ? tok : all));
}

// Two different MRN tokens in the sources are a conflict by definition — one
// patient, one MRN. Computed from the tokens themselves so it never depends
// on the model noticing; rendered with the real values and their sections.
function mrnConflicts(entries, redactedTexts, map) {
  const where = {};
  for (const e of entries) {
    for (const t of tokensIn(redactedTexts[e.id])) {
      if (!t.startsWith('[MRN_')) continue;
      (where[t] = where[t] || new Set()).add(e.section);
    }
  }
  const toks = Object.keys(where);
  if (toks.length < 2) return null;
  return {
    values: toks.map(t => map[t]),
    line: 'MRN: ' + toks.map(t => `${map[t]} in ${[...where[t]].join(' and ')}`).join(', ')
  };
}

// Model output (redacted) → what the resident sees (restored).
//   parsed            parseOutput() result
//   map               token → original, from the redaction
//   allowedAttending  Set of tokens that may stand in an attending slot
//   instructionText   the resident's instruction as typed (never sent anywhere)
//   entries/texts     source entries + their redacted texts (generation only)
function finalize({ parsed, map, allowedAttending, instructionText, entries, texts }) {
  const extra = [];
  const add = line => { if (!extra.includes(line)) extra.push(line); };
  map = map || {};

  // 1. Attending slots, on tokens
  let { note, changed } = enforceAttending(dedupeTitles(parsed.note, map),
    { allowedTokens: allowedAttending || new Set(), instructionText, map });
  if (changed) add('Attending: a name was removed from the attending line because the instruction did not name the attending — shown as Dr. ***.');

  // 2. Dates in the NOTE: every date goes out with its year, or not at all
  note = note.replace(TOKEN(), tok => {
    if (!tok.startsWith('[DATE_') || !(tok in map)) return tok;
    // "today", "tomorrow", "POD", a weekday: a relative reference the model
    // pass tokenized, not a calendar date missing its year — it goes back as written
    if (hasYear(map[tok]) || !/\d/.test(map[tok])) return map[tok];
    add(`Date without a year in the source ("${map[tok]}") — shown as *** in the note; add the full date.`);
    return '***';
  });

  // 3. Everything else restores exactly. A token that is not in the map was
  //    invented by the model — never let it through as if it were a value.
  note = scrub.restoreRedaction(note, map).replace(LEFTOVER_TOKEN, tok => {
    add(`The draft contained an unknown placeholder ${tok} — shown as ***.`);
    return '***';
  });

  const restoreList = items => items.map(i => scrub.restoreRedaction(dedupeTitles(i, map), map));
  const toConfirm = restoreList(parsed.toConfirm);
  const discrepancies = restoreList(parsed.discrepancies);

  // 4. Guaranteed MRN conflict line
  if (entries && texts) {
    const c = mrnConflicts(entries, texts, map);
    if (c && !discrepancies.some(d => c.values.every(v => d.includes(v)))) discrepancies.unshift(c.line);
  }

  // 5. Backstops the model can't be relied on for
  if (/(?:\b(?:on|from|since|until|dated|by)\s+)(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])\b(?![/\d])/i.test(note)) {
    add('The note may contain a date without a year (a month/day such as "3/14") — add the year.');
  }
  if (parsed.unstructured) add('The draft did not come back in the three-part format — check the whole note; TO CONFIRM and DISCREPANCIES could not be separated out.');
  const blanks = (note.match(/\*\*\*/g) || []).length;
  for (const line of extra) toConfirm.push(line);
  if (blanks && !toConfirm.length) toConfirm.push(`${blanks} value${blanks === 1 ? '' : 's'} in the note ${blanks === 1 ? 'is' : 'are'} still *** — fill ${blanks === 1 ? 'it' : 'them'} in before signing.`);

  return { note, to_confirm: toConfirm, discrepancies };
}

// ---- The engine ----
// deps.redact(texts)            → { texts, map, ok }   (reversible redaction)
// deps.complete({system, message, redactionOk}) → { text, model, fallback }
// Both are injected so the whole flow runs under test with no network.
// `context` (IR workspace): the patient's filed data, plan and rule lines as
// one block. It is redacted with everything else and may stand alone — a
// patient whose plan was set by hand has no pasted source.
async function run({ template, variantKey, sources, instruction, reviseNote, context }, deps) {
  const revise = typeof reviseNote === 'string';
  const instr = typeof instruction === 'string' ? instruction.replace(/\r\n?/g, '\n').trim().slice(0, MAX_INSTRUCTION_CHARS) : '';
  const variant = (template.variants || []).find(v => v.key === variantKey) || null;
  const entries = revise ? [] : normalizeSources(sources);
  const ctx = !revise && typeof context === 'string' ? context.replace(/\r\n?/g, '\n').trim().slice(0, MAX_SLOT_CHARS) : '';

  if (revise) {
    if (!reviseNote.trim()) throw inputError('There is no note to revise.');
    if (!instr) throw inputError('Say what to change.');
  } else {
    if (!entries.length && !ctx) throw inputError('Paste at least one source.');
    if (entries.reduce((n, e) => n + e.text.length, 0) > MAX_TOTAL_CHARS) throw inputError('The pasted sources are too long — trim them and try again.');
  }

  // One redaction over everything that goes out, so an identifier shared
  // between sections (or between the note and the instruction) is one token
  const texts = {};
  if (revise) texts.note = reviseNote.replace(/\r\n?/g, '\n').slice(0, MAX_NOTE_CHARS);
  for (const e of entries) texts[e.id] = e.text;
  if (ctx) texts.context = ctx;
  texts.instruction = instr;
  const red = await deps.redact(texts);

  const system = buildSystem(template, variant, { revise, context: !!ctx });
  const message = revise
    ? buildRevisePayload({ note: red.texts.note, instruction: red.texts.instruction })
    : buildSourcePayload({ entries, texts: red.texts, instruction: red.texts.instruction, map: red.map, context: ctx ? red.texts.context : '' });

  const out = await deps.complete({ system, message, redactionOk: red.ok });

  const allowedAttending = tokensIn(red.texts.instruction);
  if (revise) attendingTokens(red.texts.note).forEach(t => allowedAttending.add(t));
  const result = finalize({
    parsed: parseOutput(out.text), map: red.map, allowedAttending, instructionText: instr,
    entries: revise ? null : entries, texts: revise ? null : red.texts
  });
  return {
    note: result.note,
    to_confirm: result.to_confirm,
    // The sources are not resent on a revision, so conflicts can't be re-checked
    discrepancies: revise ? null : result.discrepancies,
    model: out.model, fallback: !!out.fallback
  };
}

function inputError(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

// A template record as stored/edited: trimmed strings, a well-formed variant list.
function cleanTemplate(input, key) {
  const str = (v, max) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');
  const variants = (Array.isArray(input.variants) ? input.variants : [])
    .map(v => ({ label: str(v && v.label, 80), focus: str(v && v.focus, 600), key: str(v && v.key, 40) }))
    .filter(v => v.label)
    .map(v => ({
      key: DOC_KEY_RE.test(v.key) ? v.key : v.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'variant',
      label: v.label, focus: v.focus
    }));
  return { key, name: str(input.name, 80), body: str(input.body, 12000), style_rules: str(input.style_rules, 4000), variants };
}

module.exports = {
  SLOTS, IR_SYSTEM, DEFAULT_TEMPLATES, WORKSPACE_TEMPLATES, DEFAULT_BY_KEY, DOC_KEY_RE,
  buildSystem, normalizeSources, emptySections, buildSourcePayload, buildRevisePayload,
  parseOutput, finalize, enforceAttending, mrnConflicts, tokenNotes, dateKey, hasYear,
  cleanTemplate, run
};
