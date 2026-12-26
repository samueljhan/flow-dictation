// IR workspace front end. Loaded after the page script, whose globals it uses
// (api, escapeHtml, showToast, showPage, uiMode, currentPage, FDMini).
//
// Nothing here keeps patient data: every view is drawn from /api/ir/* and
// every change is sent there. The only client state is which patient is open
// and which output tab / workbook sheet is showing.
(() => {
    'use strict';
    const $ = id => document.getElementById(id);
    const esc = escapeHtml;
    const pad = n => String(n).padStart(2, '0');
    // The server runs in UTC; "today" for plan dates and day offsets is the browser's
    const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
    // Display order and colours: green, yellow, white, red, gray
    const STATUS = { ready: 'Ready', pending: 'Pending', indeterminate: 'Indeterminate', deferred: 'Deferred', signed_off: 'Signed off' };
    const ORDER = ['ready', 'pending', 'indeterminate', 'deferred', 'signed_off'];
    const sClass = s => (s === 'signed_off' ? 'signedoff' : s);

    const IR = {
        boot: null,            // { procedures, reference, outputs, statuses, sedations, roles }
        patients: [],          // light rows for the rail, the List and the chat dropdown
        sel: null,             // id of the open patient
        shift: null,           // the current shift { id, shift_date }, or null before the first one
        onShift: [],           // the current shift's patients (the chat's dropdown)
        showAll: false,        // "All patients": the rail and List ignore the shift
        patient: null,         // the open patient, in full
        views: {}              // tab → render function, filled in by each section below
    };
    window.FDIr = IR;

    const call = (path, method, body) => api('/api/ir' + path, method ? { method, body: body || {} } : {});
    async function ensureBoot() {
        if (!IR.boot) IR.boot = await call('/bootstrap');
        return IR.boot;
    }
    // One call brings every patient, each marked on_shift. The rail and the
    // List show the current shift's unless "All patients" is on; the chat's
    // dropdown always follows the shift.
    async function loadPatients() {
        const d = await call('/patients?all=1');
        const all = d.patients || [];
        IR.shift = d.shift || null;
        IR.onShift = all.filter(p => p.on_shift);
        IR.patients = IR.showAll ? all : IR.onShift;
        if (IR.sel && !IR.patients.some(p => p.id === IR.sel)) { IR.sel = null; IR.patient = null; }
        return IR.patients;
    }
    const byOpened = (rows) => [...(rows || IR.patients)].sort((a, b) => b.opened - a.opened);
    // Open a patient everywhere at once: the Patients tab, the chat, the rail
    async function openPatient(id, { touch = true } = {}) {
        const d = await call('/patients/' + encodeURIComponent(id) + (touch ? '?open=1' : ''));
        IR.sel = d.patient.id;
        IR.patient = d.patient;
        const row = IR.patients.find(p => p.id === IR.sel);
        if (row && touch) row.opened = d.patient.opened;
        document.dispatchEvent(new CustomEvent('fd:ir-patient'));
        return d.patient;
    }
    // The patient to show when none has been picked: the one opened most recently
    async function ensureOpen() {
        if (IR.patient) return IR.patient;
        if (!IR.patients.length) await loadPatients();
        const first = byOpened()[0];
        return first ? openPatient(first.id, { touch: false }) : null;
    }
    function copyText(text, done) {
        const no = () => showToast('Copying was blocked. Select the text and copy it.', 3000);
        try { navigator.clipboard.writeText(text).then(() => showToast(done, 1300), no); } catch (e) { no(); }
    }
    // A stored time is readable only through the key. When the server could
    // not decrypt it (de-identified patient), the month is all there is.
    const shiftLabel = key => (key ? new Date(key + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : 'No shift');
    const monthLabel = m => (m ? m.slice(5, 7) + '/' + m.slice(0, 4) : '');
    const whenText = (at, month, opts) => (at ? new Date(at).toLocaleString(undefined, opts || { month: '2-digit', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : monthLabel(month));
    Object.assign(IR, { shiftLabel, monthLabel, whenText, call, ensureBoot, loadPatients, openPatient, ensureOpen, byOpened, copyText, today, STATUS, ORDER, sClass, esc, $ });

    // Draw whichever IR tab is showing. A storage problem (no IR_KEY) is said
    // once, in place, instead of leaving an empty page.
    async function renderTab() {
        if (uiMode !== 'ir') return;
        const view = IR.views[currentPage];
        if (!view) return;
        try {
            await ensureBoot();
            await view();
        } catch (e) {
            const host = document.querySelector('#page-' + currentPage + ' [data-ir-host]');
            if (host) host.innerHTML = '<div class="irw-error">' + esc(e.message) + '</div>';
        }
    }
    IR.renderTab = renderTab;
    document.addEventListener('fd:page', renderTab);

    // ==================== Corner chat: one thread per patient ====================
    // Same panel as the DR side (FDMini), different provider: the dropdown
    // lists patients, most recently opened first, and each has its own thread.
    const CHIPS = ['Is this patient ready?', 'What is still missing?', 'What is on the schedule?', 'What changed in the last paste?'];
    const EMPTY = 'Ask about this patient, the list, the schedule, or what you just pasted. Names, MRNs, phone numbers and dates are swapped for tokens before the question is sent, then put back in the answer.';
    const mini = () => window.FDMini.view.el;
    function bubble(role, text) {
        const d = document.createElement('div');
        d.className = 'message ' + role;
        const c = document.createElement('div');
        c.className = 'message-content';
        c.textContent = text;
        d.appendChild(c);
        mini().appendChild(d);
        mini().scrollTop = mini().scrollHeight;
        return d;
    }
    function emptyChat() {
        window.FDMini.empty(EMPTY);
        const chips = document.createElement('div');
        chips.className = 'mini-chips';
        for (const c of CHIPS) {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'irw-link'; b.textContent = c;
            b.addEventListener('click', () => { if (!chatBusy) provider.send(c); });
            chips.appendChild(b);
        }
        mini().appendChild(chips);
    }
    // "Whitlock, Marian · 48213377 · G tube · Ready", from the decrypted
    // identifiers. When they cannot be read (de-identified, key gone) the
    // server sends the record number as the name and no MRN, so the label
    // falls back to "IR-0007 · G tube · Ready". For the screen only: the chat
    // request carries the patient's id, never this text.
    const patientLabel = p => [p.name, p.deidentified ? '' : p.mrn, p.procedure, STATUS[p.status]].filter(Boolean).join(' · ');
    let chatBusy = false;
    const provider = {
        sub: 'also sees the list, the schedule and recent pastes',
        selectLabel: 'Patient for this chat',
        placeholder: 'Ask a question',
        async options() {
            await loadPatients();
            // The dropdown is the current shift's list, whatever the rail is showing
            const rows = byOpened(IR.onShift);
            if (!rows.length) return { html: '<option value="">' + (IR.shift ? 'No patients on this shift' : 'No patients yet') + '</option>', value: '', disabled: true };
            if (!IR.sel || !rows.some(p => p.id === IR.sel)) await openPatient(rows[0].id, { touch: false });
            return {
                html: rows.map(p => window.FDMiniOption(p.id, patientLabel(p))).join(''),
                value: IR.sel
            };
        },
        // Picking a patient here opens that patient in the Patients tab too
        async select(id) {
            if (!id) return;
            await openPatient(id);
            await renderTab();
        },
        async load(current) {
            if (!IR.sel) return window.FDMini.empty('File a paste on the Patients tab to start a patient. Each patient has their own conversation here.');
            const id = IR.sel;
            const d = await call('/chat?patient_id=' + encodeURIComponent(id));
            if (!current() || id !== IR.sel) return;
            if (!d.messages.length) return emptyChat();
            mini().innerHTML = '';
            for (const m of d.messages) bubble(m.role, m.content);
        },
        async send(text) {
            if (!IR.sel) return showToast('Open a patient first.', 2500);
            const id = IR.sel;
            chatBusy = true;
            if (mini().querySelector('.mini-empty')) mini().innerHTML = '';
            bubble('user', text);
            const wait = bubble('assistant', 'Thinking…');
            try {
                const d = await call('/chat', 'POST', { patient_id: id, message: text, today: today() });
                if (id === IR.sel) wait.firstChild.textContent = d.text;
            } catch (e) {
                wait.firstChild.textContent = '⚠️ ' + e.message;
                wait.firstChild.style.color = '#dc7a7a';
            } finally { chatBusy = false; }
        }
    };
    window.FDMini.register('ir', provider);
    // A patient opened anywhere else moves the chat to that patient's thread
    document.addEventListener('fd:ir-patient', () => { if (uiMode === 'ir' && window.FDMini.isOpen()) window.FDMini.refresh(); });
})();

// ==================== Patients tab ====================
// Rail of patients, a working column (paste → File it, status and plan,
// Overview) and an output column (the six notes). The layout, wording and
// interactions follow ir-workflow-demo.html.
(() => {
    'use strict';
    const IR = window.FDIr;
    const { $, esc, call, STATUS, ORDER, sClass, today } = IR;
    const host = $('irPatientsView');
    const ui = { out: 'consult', filed: null, menu: null, showHid: false, adjust: false, showData: false, sugIdx: 0, building: null, refreshing: false };
    const P = () => IR.patient;
    const locked = () => !P() || P().deidentified;

    function flash(id, msg, isError) {
        const f = $(id);
        if (!f) return;
        f.textContent = msg;
        f.classList.toggle('err', !!isError);
        clearTimeout(f._t);
        f._t = setTimeout(() => { f.textContent = ''; }, isError ? 5000 : 2400);
    }
    const opt = (val, label, sel) => '<option value="' + esc(val) + '"' + (val === sel ? ' selected' : '') + '>' + esc(label) + '</option>';
    const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

    function skeleton() {
        if ($('irPaste')) return;
        host.innerHTML = `
<aside class="rail" aria-label="Patients"><div class="shiftbar" id="irShiftBar"></div><div class="rail-list" id="irRail"></div></aside>
<div class="work"><div class="cols">
  <div class="col">
    <div class="card stack">
      <div class="head">Paste <span class="sub">notes, labs, imaging, list rows, or your plan in a sentence</span></div>
      <textarea id="irPaste" spellcheck="false" autocomplete="off" aria-label="Paste chart text or type the plan" placeholder="Paste anything here. A new MRN starts a new patient, a known MRN goes to that patient, and text with no MRN goes to the patient you have open."></textarea>
      <div class="actions"><button class="primary" id="irFileBtn" data-act="file">File it</button><span class="sp"></span><span class="flash" id="irFlash0" role="status"></span></div>
      <div class="filed" id="irFiled" hidden></div>
    </div>
    <div id="irPlanCard"></div>
    <div class="card" id="irOverview" hidden></div>
  </div>
  <div class="col" id="irOutCol" hidden>
    <div class="card"><div class="head">Outputs <span class="sub">click to view, double-click to copy</span></div><div class="otabs" id="irOtabs" role="tablist"></div></div>
    <div class="card stack">
      <div class="stale" id="irStale" hidden><span>You edited this text. Newly filed data is not applied to it.</span><button class="ghost" data-act="regen">Discard edits and rebuild</button></div>
      <textarea id="irOutText" spellcheck="false" autocomplete="off" aria-label="Generated text"></textarea>
      <div class="actions"><button class="ghost" id="irBuildBtn" data-act="build">Rebuild</button><span class="badge-stale" id="irOutBadge" hidden>Out of date</span><span class="flash" id="irFlash" role="status"></span><span class="sp"></span><span class="dim" id="irOutMeta" style="font-size:11.5px"></span></div>
      <div id="irConfirmBox" hidden></div>
    </div>
  </div>
</div></div>`;
    }

    // ---- Rail ----
    function renderRail() {
        const rail = $('irRail');
        if (!rail) return;
        rail.innerHTML = IR.patients.length ? IR.patients.map(p =>
            `<button class="pt s-${sClass(p.status)}${p.id === IR.sel ? ' sel' : ''}" data-pt="${esc(p.id)}"><span class="nm">${esc(p.name)}</span><span class="pr">${esc(p.procedure)}${p.loc ? ' · ' + esc(p.loc) : ''}</span><span class="row"><span class="pill ${sClass(p.status)}">${STATUS[p.status]}</span>${p.complete ? '<span class="pill done">✓ Done</span>' : ''}${p.deidentified ? '<span class="pill deid">De-identified</span>' : ''}${p.flags ? `<span class="count red">${plural(p.flags, 'flag')}</span>` : ''}${p.needed ? `<span class="count">${p.needed} needed</span>` : ''}</span></button>`).join('')
            : `<div class="rail-empty">${IR.shift && !IR.showAll ? 'No patients on this shift yet. Paste a consult and press File it, or turn on All patients.' : 'No patients yet. Paste a consult and press File it.'}</div>`;
        renderShiftBar();
    }

    // ---- Shift ----
    // The date of the working list. Starting a shift offers the patients of
    // the latest earlier shift to carry over, whatever the gap. Patients
    // left behind stay on their old shift.
    const shiftUi = { open: false, date: '', info: null, groups: null, checked: new Set(), busy: false, error: '' };
    function renderShiftBar() {
        const bar = $('irShiftBar');
        if (!bar) return;
        let panel = '';
        if (shiftUi.open) {
            const i = shiftUi.info, g = shiftUi.groups;
            let body = '<p class="note-sm">Loading…</p>';
            if (shiftUi.error) body = `<p class="note-sm err">${esc(shiftUi.error)}</p>`;
            else if (i) {
                const verb = i.existing ? 'Open shift' : 'Start shift';
                if (i.carry && g && g.length) {
                    body = `<div class="carry-head">Carry over from ${esc(IR.shiftLabel(i.previous.shift_date))}</div>` +
                        g.map(grp => `<div class="carry-group"><div class="carry-status"><span class="pill ${sClass(grp.status)}">${esc(grp.label)}</span></div>` +
                            grp.patients.map(p => `<label class="carry-row"><input type="checkbox" data-carry="${esc(p.id)}"${shiftUi.checked.has(p.id) ? ' checked' : ''}><span class="nm">${esc(p.name)}</span><span class="pr">${esc(p.procedure)}${p.complete ? ' · done' : ''}</span></label>`).join('') + '</div>').join('') +
                        `<button class="primary" data-act="shift-carry"${shiftUi.busy ? ' disabled' : ''}>${verb} with ${plural(shiftUi.checked.size, 'patient')}</button>` +
                        `<button class="irw-link" data-act="shift-empty"${shiftUi.busy ? ' disabled' : ''}>${i.existing ? 'Open without carrying anyone over' : 'Also start empty'}</button>` +
                        '<p class="note-sm">Patients you leave unticked stay on the earlier shift. Find them under All patients.</p>';
                } else {
                    const why = !i.previous ? (i.existing ? '' : 'No earlier shift to carry over from.')
                        : `Nobody is left on ${IR.shiftLabel(i.previous.shift_date)} to carry over.`;
                    body = `<button class="primary" data-act="shift-empty"${shiftUi.busy ? ' disabled' : ''}>${verb}</button>` +
                        `<p class="note-sm">${esc(why)}${i.existing ? ' This date already has a shift; opening it shows its patients.' : ' The list starts empty. Earlier patients stay on their shift, under All patients.'}</p>`;
                }
            }
            panel = `<div class="shift-panel" id="irShiftPanel"><label>Shift date<input type="date" id="irShiftDate" value="${esc(shiftUi.date)}"></label>${body}</div>`;
        }
        bar.innerHTML = `<button class="shift-btn" data-act="shift-toggle" aria-expanded="${shiftUi.open}"><span class="lbl">Shift</span><b>${esc(IR.shiftLabel(IR.shift && IR.shift.shift_date))}</b></button>` +
            `<label class="all-toggle"><input type="checkbox" id="irShowAll"${IR.showAll ? ' checked' : ''}>All patients</label>${panel}`;
    }
    async function loadShiftPanel() {
        const date = shiftUi.date;
        shiftUi.info = null; shiftUi.groups = null; shiftUi.error = ''; shiftUi.checked = new Set();
        renderShiftBar();
        try {
            const info = await call('/shifts/current?date=' + encodeURIComponent(date));
            let groups = null;
            if (info.carry) groups = (await call('/shifts/' + info.previous.id + '/candidates')).groups;
            if (shiftUi.date !== date) return;
            shiftUi.info = info; shiftUi.groups = groups;
            (groups || []).forEach(g => g.patients.forEach(p => { if (p.checked) shiftUi.checked.add(p.id); }));
        } catch (e) { shiftUi.error = e.message; }
        renderShiftBar();
    }
    function openShiftPanel() {
        shiftUi.open = !shiftUi.open;
        if (!shiftUi.open) return renderShiftBar();
        shiftUi.date = today();
        loadShiftPanel();
    }
    async function startShift(ids) {
        if (shiftUi.busy) return;
        shiftUi.busy = true; renderShiftBar();
        try {
            await flushSave();
            const d = await call('/shifts', 'POST', { shift_date: shiftUi.date, carry_patient_ids: ids });
            shiftUi.open = false;
            ui.filed = null;
            await IR.loadPatients();
            if (!IR.sel) await IR.ensureOpen();
            renderAll();
            flash('irFlash0', 'Shift ' + IR.shiftLabel(d.shift.shift_date) + (d.carried ? ' started with ' + plural(d.carried, 'patient') : ' is open'));
        } catch (e) { shiftUi.error = e.message; }
        shiftUi.busy = false;
        renderShiftBar();
    }

    // ---- What File it just did ----
    function renderFiled() {
        const f = ui.filed, box = $('irFiled');
        box.hidden = !f;
        if (!f) return;
        box.innerHTML = `<div>Filed to <b>${esc(f.who)}</b> under <b>${esc(f.slot_label)}</b>. ${plural(f.identifiers, 'identifier')} replaced before the model step.</div><ul>${f.changes.map(c => `<li>${esc(c)}</li>`).join('')}</ul>
<details><summary>What the model received</summary><div class="mono">${esc(f.received)}</div></details>`;
    }

    // ---- Status and plan ----
    const procActive = p => p.status === 'ready' || p.status === 'pending';   // indeterminate: no date or sedation yet
    function planLineText(p) {
        const a = procActive(p);
        return [p.procedure.key ? p.procedure.short_name : 'procedure not set', a ? (p.facts.plan.date || 'date not set') : '',
            a ? p.sedation + (p.sedation === 'Local only' ? '' : ' sedation') : '', p.attending ? 'Dr. ' + p.attending : 'attending not set',
            p.outpatient ? 'outpatient' : ''].filter(Boolean).join(' · ');
    }
    function renderPlan() {
        const p = P(), box = $('irPlanCard');
        if (!p) { box.innerHTML = ''; return; }
        const f = p.facts, l = f.labs, dis = p.deidentified ? ' disabled' : '';
        const v = x => (x === 0 || x ? String(x) : '***');
        const consent = f.capacity === 'yes' ? 'Patient can sign'
            : f.capacity === 'no' ? (f.contact.name ? [f.contact.rel, f.contact.name, f.contact.phone].filter(Boolean).join(' ') : 'Cannot consent, no surrogate on file') : 'Capacity not assessed';
        box.innerHTML = `
${p.deidentified ? '<div class="banner" style="margin-bottom:12px">This patient has been de-identified. The name, MRN and every other identifier were removed, so stored text shows tokens such as [NAME_1] in their place. The record can be read but no longer changed.</div>' : ''}
<div class="card"><div class="head">Status <span class="sub">${esc(p.name.display)} · MRN ${esc(v(p.mrn))}${f.age ? ' · ' + esc(f.age) + ' ' + esc(f.sex) : ''}${p.carried_from ? ' · carried over from ' + esc(IR.shiftLabel(p.carried_from)) : ''}</span></div>
  <div class="seg" role="group" aria-label="Status">${ORDER.map(k => `<button class="${sClass(k)}${p.status === k ? ' on' : ''}" data-status="${k}" aria-pressed="${p.status === k}"${dis}>${STATUS[k]}</button>`).join('')}</div>
  <p class="planline" id="irPlanLine">${esc(planLineText(p))}</p>
  <div class="checks">
    <label><input type="checkbox" data-check="consented"${p.consented ? ' checked' : ''}${dis}>Consent obtained</label>
    <label><input type="checkbox" data-check="complete"${p.complete ? ' checked' : ''}${dis}>Procedure complete</label>
    <label><input type="checkbox" data-check="scrubbed_in"${p.scrubbed_in ? ' checked' : ''}${dis}>I scrubbed in</label>
  </div>
  <details class="sub" id="irAdjust"${ui.adjust ? ' open' : ''}><summary><span class="chev">▶</span> Adjust plan by hand</summary>
    <div class="grid">
      <div class="wide combo"><label for="irProcQ">Procedure</label><input id="irProcQ" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="irProcSug" value="${esc(p.procedure.key ? p.procedure.short_name : '')}" placeholder="Type to search, or type a new one"${dis}><div class="clist" id="irProcSug" role="listbox" hidden></div></div>
      <label>Date (MM/DD/YYYY)<input id="irDate" data-plan="date" autocomplete="off" value="${esc(f.plan.date)}"${dis}></label>
      <label>Sedation<select data-plan="sedation"${dis}>${IR.boot.sedations.map(s => opt(s, s, p.sedation)).join('')}</select></label>
      <label>Attending (last name)<input data-plan="attending" autocomplete="off" value="${esc(p.attending)}"${dis}></label>
      <label class="wide">Reason or extra plan line<input data-plan="comment" autocomplete="off" value="${esc(f.plan.comment)}"${dis}></label>
    </div>
    ${p.procedure.no_reference ? '<p class="note-sm">“' + esc(p.procedure.short_name) + '” is a procedure you added, and it has no reference entry yet: bleeding risk, antibiotic prophylaxis and consent wording are not set, so the notes leave them as ***. Set them under Settings › IR › Procedures you added.</p>' : ''}
  </details>
  <details class="sub" id="irFiledData"${ui.showData ? ' open' : ''}><summary><span class="chev">▶</span> Filed data <span class="dim">· ${plural(p.sources.length, 'source')}</span></summary>
    <dl class="kv"><dt>Record</dt><dd>${esc(p.record_no)}</dd><dt>Location</dt><dd>${esc(v(f.loc))}</dd><dt>Reason</dt><dd>${esc(v(f.reason))}</dd>
      <dt>Labs</dt><dd>${esc(`Hgb ${v(l.hgb)}, platelets ${v(l.plt)}, Cr ${v(l.cr)} (${v(l.date)})` + (l.inr ? `, INR ${l.inr} (${v(l.inr_date)})` : ', no INR'))}</dd>
      <dt>Blood thinners</dt><dd>${esc(f.meds.join(', ') || 'None on file')}</dd>
      <dt>Consent</dt><dd>${esc(consent)}</dd>
      <dt>Exam source</dt><dd>${esc(f.exam.source === 'mine' ? 'My exam' : f.exam.source ? 'From a pasted note' : 'None')}</dd></dl>
    ${p.sources.map(s => `<div class="src"><span>${esc(s.label)}</span><span>${esc(IR.whenText(s.at, s.month, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))} · ${Number(s.chars).toLocaleString()} chars</span></div>`).join('')}
  </details>
</div>`;
    }

    // ---- Procedure type-ahead: most used first, typing filters, "Add …" for a new one ----
    const procLabel = () => (P() && P().procedure.key ? P().procedure.short_name : '');
    function renderSug(q) {
        const box = $('irProcSug'), inp = $('irProcQ');
        if (!box) return;
        const t = q.trim().toLowerCase(), all = IR.boot.procedures;
        const rows = all.filter(x => !t || x.short_name.toLowerCase().includes(t) || x.name.toLowerCase().includes(t));
        const exact = all.some(x => x.short_name.toLowerCase() === t || x.name.toLowerCase() === t);
        const add = !!t && !exact;
        ui.sugIdx = Math.max(0, Math.min(ui.sugIdx, rows.length - (add ? 0 : 1)));
        box.innerHTML = rows.map((x, i) => `<button type="button" role="option" class="sug${i === ui.sugIdx ? ' hi' : ''}" data-pick="${esc(x.key)}"><span><b>${esc(x.short_name)}</b>${x.name !== x.short_name ? `<i>${esc(x.name)}</i>` : ''}</span><em>${x.custom ? 'added by you · ' : ''}${plural(x.use_count, 'use')}</em></button>`).join('') +
            (add ? `<button type="button" role="option" class="sug add${rows.length === ui.sugIdx ? ' hi' : ''}" data-addproc="1"><span><b>Add “${esc(q.trim())}”</b><i>saved to your procedure list for next time</i></span></button>` : '') || '<div class="sug none">No procedures yet</div>';
        box.hidden = false;
        inp.setAttribute('aria-expanded', 'true');
        const hi = box.querySelector('.hi');
        if (hi) hi.scrollIntoView({ block: 'nearest' });
    }
    function closeSug(restore) {
        const box = $('irProcSug'), inp = $('irProcQ');
        if (!box) return;
        box.hidden = true;
        inp.setAttribute('aria-expanded', 'false');
        if (restore) inp.value = procLabel();
    }

    // ---- Overview ----
    function renderOverview() {
        const p = P(), box = $('irOverview');
        box.hidden = !p;
        if (!p) return;
        const o = p.overview, dis = p.deidentified ? ' disabled' : '';
        const read = o.bullets.filter(b => b.read), show = ui.showHid ? o.bullets : o.bullets.filter(b => !b.read);
        // The bullets are rewritten only when the resident asks. A filing or a
        // plan change marks them out of date; the summary line above them is
        // always current (it falls back to the rule-based line).
        const head = p.deidentified ? '' : `<button class="ghost sm" data-act="rebuild-overview"${ui.refreshing ? ' disabled' : ''}>${ui.refreshing ? 'Rebuilding…' : o.built ? 'Rebuild' : 'Build'}</button>` +
            (o.stale && !ui.refreshing ? `<span class="badge-stale">${o.built ? 'Out of date' : 'Not built yet'}</span>` : '');
        box.innerHTML = `<div class="head">Overview ${head}</div><p class="oblurb">${esc(o.summary)}</p><ul class="ob">` +
            show.map(b => {
                const open = ui.menu === b.hash, d = `data-hash="${esc(b.hash)}"`;
                return `<li class="${b.kind === 'red_flag' ? 'red' : ''}${b.read ? ' off' : ''}${open || b.rating || b.note ? ' has' : ''}"><span class="ot">${esc(b.text)}</span>${b.rating ? `<span class="mark">${b.rating === 'up' ? '👍' : '👎'}</span>` : ''}${b.note ? '<span class="mark" title="You left a note">✎</span>' : ''}${p.deidentified ? '' : `<button class="more" data-more="1" ${d} aria-label="Rate, add a note, or mark read" aria-expanded="${open}">…</button>`}</li>` +
                    (open ? `<li class="fb"><div class="fbrow"><button class="${b.rating === 'up' ? 'on' : ''}" data-rate="up" ${d} aria-pressed="${b.rating === 'up'}">👍 Useful</button><button class="${b.rating === 'down' ? 'on' : ''}" data-rate="down" ${d} aria-pressed="${b.rating === 'down'}">👎 Not useful</button><span class="sp"></span><button data-read="1" ${d}>${b.read ? 'Mark unread' : 'Mark read'}</button><button data-more="1" ${d}>Done</button></div><input id="irFbNote" data-fb="1" ${d} autocomplete="off" value="${esc(b.note || '')}" placeholder="Note about this suggestion (stored, does not change the bullet)" aria-label="Note about this suggestion"></li>` : '');
            }).join('') +
            o.notes.map(n => `<li class="mine"><input data-note="${n.id}" autocomplete="off" value="${esc(n.text)}" aria-label="Note"${dis}>${p.deidentified ? '' : `<button class="x" data-delnote="${n.id}" aria-label="Remove note">×</button>`}</li>`).join('') +
            (p.deidentified ? '' : '<li class="mine"><input id="irNoteNew" autocomplete="off" placeholder="Add a note, then press Enter" aria-label="New note"></li>') + '</ul>' +
            (read.length ? `<button class="irw-link" data-act="showhid">${ui.showHid ? 'Hide' : 'Show'} ${read.length} marked read</button>` : '');
    }

    // ---- Outputs ----
    const outName = key => (IR.boot.outputs.find(o => o[0] === key) || [key, key])[1];
    function renderOutputs() {
        const p = P();
        $('irOutCol').hidden = !p;
        if (!p) return;
        $('irOtabs').innerHTML = IR.boot.outputs.map(([k, t]) => `<button class="otab${k === ui.out ? ' active' : ''}" data-out="${k}" role="tab" aria-selected="${k === ui.out}">${esc(t)}</button>`).join('');
        const d = p.drafts[ui.out], ta = $('irOutText');
        ta.readOnly = !!p.deidentified;
        // A build already running for this patient and tab keeps the box
        if (ui.building && ui.buildingFor === p.id + ':' + ui.out) return;
        if (d) return showDraft(d);
        // Nothing is built until the resident asks for it
        ta.disabled = false; ta.value = '';
        ta.placeholder = p.deidentified ? 'This output was never built for this patient.'
            : 'Not built yet. Press Build to write the ' + outName(ui.out).toLowerCase() + ' from the filed data and the plan.';
        $('irStale').hidden = true; $('irOutMeta').textContent = ''; $('irConfirmBox').hidden = true;
        buildControls(null);
    }
    // The Build / Rebuild button and its "Out of date" badge. An edited output
    // has its own "Discard edits and rebuild" instead, and is never marked.
    function buildControls(d, building) {
        const btn = $('irBuildBtn'), badge = $('irOutBadge'), p = P();
        btn.hidden = !p || p.deidentified || !!(d && d.edited);
        btn.disabled = !!building;
        btn.textContent = building ? 'Building…' : d ? 'Rebuild' : 'Build';
        badge.hidden = building || !d || !d.stale || d.edited || p.deidentified;
    }
    function showDraft(d) {
        const ta = $('irOutText');
        ta.disabled = false;
        ta.placeholder = '';
        if (ta.value !== d.text) ta.value = d.text;
        buildControls(d);
        $('irStale').hidden = !d.edited;
        $('irOutMeta').textContent = d.model_name ? 'Built by ' + d.model_name : '';
        const box = $('irConfirmBox'), items = d.to_confirm || [];
        box.hidden = !items.length || d.edited;
        box.innerHTML = items.length ? '<div class="confirm-head">To confirm</div><ul class="confirm">' + items.map(i => '<li>' + esc(i) + '</li>').join('') + '</ul>' : '';
    }
    // Build (or rebuild) one output — only ever from a click. A build that
    // finishes after the resident has moved to another patient or tab is kept
    // for later, not shown.
    function build(key) {
        const id = IR.sel, ta = $('irOutText');
        ta.value = '';
        ta.placeholder = 'Building the ' + outName(key).toLowerCase() + '…';
        ta.disabled = true;
        $('irStale').hidden = true; $('irConfirmBox').hidden = true; $('irOutMeta').textContent = '';
        buildControls(P().drafts[key], true);
        ui.buildingFor = id + ':' + key;
        const run = call('/patients/' + id + '/outputs/' + key, 'POST', { today: today(), rebuild: true })
            .then(d => {
                if (IR.sel !== id) return null;
                P().drafts[key] = d.draft;
                if (key === 'blurb') { P().overview.summary = d.draft.text; renderOverview(); refreshRows(); }
                if (ui.building === run) { ui.building = null; ui.buildingFor = null; }
                if (ui.out === key) showDraft(d.draft);
                return d.draft;
            })
            .catch(e => {
                if (ui.building === run) { ui.building = null; ui.buildingFor = null; }
                if (IR.sel === id && ui.out === key) { renderOutputs(); flash('irFlash', 'Could not build this output: ' + e.message, true); }
                return null;
            })
            .finally(() => { if (ui.building === run) ui.building = null; });
        ui.building = run;
        return run;
    }
    // Edits are kept as typed (after a short pause) until the resident rebuilds
    let saveTimer = null, saveFn = null;
    function queueSave() {
        const id = IR.sel, key = ui.out, text = $('irOutText').value;
        clearTimeout(saveTimer);
        saveFn = async () => {
            saveFn = null;
            try {
                const d = await call('/patients/' + id + '/outputs/' + key, 'PUT', { text });
                if (IR.sel !== id || !P().drafts[key]) return;
                Object.assign(P().drafts[key], { text, edited: d.edited });
                if (ui.out === key && $('irOutText').value === text) { $('irStale').hidden = !d.edited; $('irConfirmBox').hidden = d.edited || !(P().drafts[key].to_confirm || []).length; }
            } catch (e) { flash('irFlash', 'Could not save your edit: ' + e.message, true); }
        };
        saveTimer = setTimeout(() => saveFn && saveFn(), 700);
    }
    const flushSave = () => { clearTimeout(saveTimer); return saveFn ? saveFn() : Promise.resolve(); };
    // Double-click: copy what is on screen and store it as a note version
    async function copyOutput() {
        const id = IR.sel, key = ui.out;
        if (ui.building) await ui.building;
        await flushSave();
        if (IR.sel !== id || ui.out !== key) return;
        const text = $('irOutText').value;
        if (!text.trim()) return flash('irFlash', 'Nothing to copy yet', true);
        let copied = true;
        try { await navigator.clipboard.writeText(text); } catch (e) { copied = false; }
        try {
            await call('/patients/' + id + '/outputs/' + key + '/copy', 'POST', { text, today: today() });
            flash('irFlash', copied ? outName(key) + ' copied' : 'Copying was blocked. Select the text and copy it.', !copied);
        } catch (e) { flash('irFlash', (copied ? 'Copied, but the version was not stored: ' : 'Not copied: ') + e.message, true); }
    }

    // ---- After any change to the filed data or the plan ----
    // Nothing here calls a model: the server marks the Overview and the built
    // outputs stale, and the badges say so until the resident presses Rebuild.
    async function refreshRows() {
        try { await IR.loadPatients(); renderRail(); } catch (e) { /* the rail keeps what it has */ }
    }
    // The Overview bullets, rewritten on request
    async function rebuildOverview() {
        const id = IR.sel, p = P();
        if (!p || p.deidentified || ui.refreshing) return;
        ui.refreshing = true; keepFocus(renderOverview);
        try {
            const d = await call('/patients/' + id + '/overview', 'POST', { today: today() });
            if (IR.sel === id) { P().overview = d.patient.overview; refreshRows(); }
        } catch (e) { flash('irFlash0', 'The Overview could not be rebuilt: ' + e.message, true); }
        ui.refreshing = false;
        if (IR.sel === id) keepFocus(renderOverview);
    }
    // Re-render a card without losing the caret in one of its inputs
    function keepFocus(render) {
        const a = document.activeElement, sel = a && host.contains(a) && (a.id ? '#' + a.id : a.dataset.note ? `[data-note="${a.dataset.note}"]` : null);
        const val = a && sel ? a.value : null, pos = a && sel ? a.selectionStart : null;
        render();
        if (!sel) return;
        const b = host.querySelector(sel);
        if (b) { b.value = val; b.focus(); try { b.setSelectionRange(pos, pos); } catch (e) { /* not a text field */ } }
    }
    function applyPatient(patient) {
        IR.patient = patient; IR.sel = patient.id;
        renderPlan(); renderOverview(); renderOutputs(); refreshRows();
    }
    async function savePlan(body, okMsg) {
        const id = IR.sel;
        try {
            await flushSave();
            const d = await call('/patients/' + id, 'PUT', { ...body, today: today() });
            if (IR.sel !== id) return;
            applyPatient(d.patient);
            if (d.message || okMsg) flash('irFlash0', d.message || okMsg);
            if (body.procedure_key || body.procedure_name) IR.boot.procedures = (await call('/procedures')).procedures;
        } catch (e) {
            flash('irFlash0', e.message, true);
            if (IR.sel === id) renderPlan();          // put the control back where the data is
        }
    }
    async function fileIt() {
        const ta = $('irPaste'), text = ta.value, btn = $('irFileBtn');
        if (!text.trim()) return flash('irFlash0', 'Nothing to file', true);
        btn.disabled = true; btn.textContent = 'Filing…';
        try {
            await flushSave();
            const d = await call('/file', 'POST', { text, patient_id: IR.sel, today: today() });
            ta.value = '';
            ui.filed = d.filed; ui.menu = null;
            IR.boot.procedures = (await call('/procedures')).procedures;
            renderFiled();
            applyPatient(d.patient);
            document.dispatchEvent(new CustomEvent('fd:ir-patient'));
            flash('irFlash0', d.filed.case_message || 'Filed');
        } catch (e) { flash('irFlash0', e.message, true); }
        finally { btn.disabled = false; btn.textContent = 'File it'; }
    }
    async function feedback(hash, body) {
        const id = IR.sel;
        try {
            const d = await call('/patients/' + id + '/overview-feedback', 'PUT', { hash, today: today(), ...body });
            if (IR.sel !== id) return;
            const b = P().overview.bullets.find(x => x.hash === hash);
            if (b) Object.assign(b, { rating: d.feedback.rating, note: d.feedback.note, read: d.feedback.read });
        } catch (e) { flash('irFlash0', e.message, true); }
    }

    function renderAll() {
        renderRail(); renderFiled(); renderPlan(); renderOverview(); renderOutputs();
        if (!P()) $('irPlanCard').innerHTML = IR.patients.length ? '' : '<div class="card"><div class="head">No patient open</div><p class="note-sm">Paste a consult request, an H&amp;P, labs or a list row above and press File it. A paste that carries an MRN starts that patient; everything you file afterwards is sorted to the right patient the same way.</p></div>';
    }
    IR.views['ir-patients'] = async () => {
        skeleton();
        await IR.loadPatients();
        if (IR.sel) await IR.openPatient(IR.sel, { touch: false });
        else await IR.ensureOpen();
        renderAll();
    };
    document.addEventListener('fd:ir-patient', () => { if (currentPage === 'ir-patients' && $('irPaste')) { renderRail(); } });

    // ---- Events ----
    host.addEventListener('click', async e => {
        const t = e.target.closest('button');
        if (!t || t.disabled) return;
        if (t.dataset.pt) {
            if (t.dataset.pt === IR.sel) return;
            await flushSave();
            ui.filed = null; ui.menu = null; ui.showHid = false;
            try { await IR.openPatient(t.dataset.pt); } catch (err) { return flash('irFlash0', err.message, true); }
            renderAll();
            return;
        }
        if (t.dataset.act === 'shift-toggle') return openShiftPanel();
        if (t.dataset.act === 'shift-carry') return startShift([...shiftUi.checked]);
        if (t.dataset.act === 'shift-empty') return startShift([]);
        if (t.dataset.status) { if (P().status !== t.dataset.status) savePlan({ status: t.dataset.status, via: 'status_button' }); return; }
        if (t.dataset.pick) { ui.adjust = true; closeSug(false); return savePlan({ procedure_key: t.dataset.pick }, 'Procedure set'); }
        if (t.dataset.addproc) { ui.adjust = true; const name = $('irProcQ').value.trim(); closeSug(false); return savePlan({ procedure_name: name }, 'Procedure added to your list'); }
        if (t.dataset.out) {
            if (e.detail >= 2 && t.dataset.out === ui.out) return copyOutput();
            if (t.dataset.out === ui.out && !ui.building && P().drafts[ui.out]) return;
            await flushSave();
            ui.out = t.dataset.out; renderOutputs();
            return;
        }
        if (t.dataset.more) { ui.menu = ui.menu === t.dataset.hash ? null : t.dataset.hash; renderOverview(); if (ui.menu) $('irFbNote').focus(); return; }
        if (t.dataset.rate) {
            const b = P().overview.bullets.find(x => x.hash === t.dataset.hash);
            await feedback(t.dataset.hash, { rating: b && b.rating === t.dataset.rate ? '' : t.dataset.rate });
            return renderOverview();
        }
        if (t.dataset.read) {
            const b = P().overview.bullets.find(x => x.hash === t.dataset.hash);
            ui.menu = null;
            await feedback(t.dataset.hash, { read: !(b && b.read) });
            renderOverview(); refreshRows();
            return;
        }
        if (t.dataset.delnote) {
            try { await call('/notes/' + t.dataset.delnote, 'DELETE'); } catch (err) { return flash('irFlash0', err.message, true); }
            P().overview.notes = P().overview.notes.filter(n => String(n.id) !== t.dataset.delnote);
            return renderOverview();
        }
        const a = t.dataset.act;
        if (a === 'file') return fileIt();
        if (a === 'showhid') { ui.showHid = !ui.showHid; return renderOverview(); }
        if (a === 'regen') { clearTimeout(saveTimer); saveFn = null; return build(ui.out); }
        if (a === 'build') { await flushSave(); return build(ui.out); }
        if (a === 'rebuild-overview') return rebuildOverview();
    });
    host.addEventListener('input', e => {
        const t = e.target;
        if (t.id === 'irProcQ') { ui.sugIdx = 0; return renderSug(t.value); }
        if (t.id === 'irOutText' && P() && P().drafts[ui.out]) { $('irStale').hidden = false; queueSave(); }
    });
    host.addEventListener('change', async e => {
        const t = e.target;
        if (t.id === 'irShiftDate') { if (t.value) { shiftUi.date = t.value; loadShiftPanel(); } return; }
        if (t.dataset.carry) { shiftUi.checked[t.checked ? 'add' : 'delete'](t.dataset.carry); return renderShiftBar(); }
        if (t.id === 'irShowAll') {
            IR.showAll = t.checked;
            try { await IR.loadPatients(); if (!IR.sel) await IR.ensureOpen(); } catch (err) { flash('irFlash0', err.message, true); }
            return renderAll();
        }
        if (locked()) return;
        if (t.dataset.check) return savePlan({ [t.dataset.check]: t.checked });
        if (t.dataset.plan) return savePlan({ [t.dataset.plan]: t.value });
        if (t.dataset.fb) { await feedback(t.dataset.hash, { note: t.value }); return; }
        if (t.dataset.note) {
            const id = t.dataset.note, text = t.value.trim();
            try {
                await call('/notes/' + id, 'PUT', { text });
                const notes = P().overview.notes;
                if (!text) { P().overview.notes = notes.filter(n => String(n.id) !== id); keepFocus(renderOverview); }
                else notes.find(n => String(n.id) === id).text = text;
            } catch (err) { flash('irFlash0', err.message, true); }
        }
    });
    host.addEventListener('keydown', async e => {
        const t = e.target;
        if (t.id === 'irFbNote' && (e.key === 'Enter' || e.key === 'Escape')) {
            e.preventDefault();
            if (e.key === 'Enter') await feedback(t.dataset.hash, { note: t.value });
            ui.menu = null;
            return renderOverview();
        }
        if (t.id === 'irNoteNew' && e.key === 'Enter') {
            e.preventDefault();
            const text = t.value.trim();
            if (!text) return;
            t.disabled = true;
            try {
                const d = await call('/patients/' + IR.sel + '/notes', 'POST', { text });
                P().overview.notes.push(d.note);
            } catch (err) { flash('irFlash0', err.message, true); }
            renderOverview();
            if ($('irNoteNew')) $('irNoteNew').focus();
            return;
        }
        if (t.dataset && t.dataset.note && e.key === 'Enter') { e.preventDefault(); t.blur(); if ($('irNoteNew')) $('irNoteNew').focus(); return; }
        if (t.id === 'irPaste' && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); return fileIt(); }
        if (t.id === 'irProcQ') {
            const n = $('irProcSug').querySelectorAll('button').length;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                ui.sugIdx = (ui.sugIdx + (e.key === 'ArrowDown' ? 1 : n - 1)) % Math.max(n, 1);
                renderSug(t.value === procLabel() ? '' : t.value);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                const b = $('irProcSug').querySelector('.hi') || $('irProcSug').querySelector('button');
                if (b) b.click();
            } else if (e.key === 'Escape') { closeSug(true); t.blur(); }
        }
    });
    host.addEventListener('focusin', e => { if (e.target.id === 'irProcQ') { e.target.select(); ui.sugIdx = 0; renderSug(''); } });
    host.addEventListener('focusout', e => {
        if (e.target.id === 'irProcQ') setTimeout(() => { if (document.activeElement !== $('irProcQ')) closeSug(true); }, 150);
    });
    // Keep focus in the box while a suggestion is being clicked
    host.addEventListener('mousedown', e => { if (e.target.closest('.clist')) e.preventDefault(); });
    host.addEventListener('toggle', e => {
        if (e.target.id === 'irAdjust') ui.adjust = e.target.open;
        if (e.target.id === 'irFiledData') ui.showData = e.target.open;
    }, true);
    // Leaving the tab or the page must not lose the last keystrokes
    document.addEventListener('fd:page', () => { flushSave(); });
    window.addEventListener('pagehide', () => { flushSave(); });
})();

// ==================== Guideline reference (read-only) ====================
// One renderer, used by IR › Workbook and by Settings › IR.
(() => {
    'use strict';
    const IR = window.FDIr;
    const { esc } = IR;
    const tbl = (heads, rows, empty) => '<div class="scroll"><table><thead><tr>' + heads.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' +
        (rows.length ? rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('')
            : '<tr><td colspan="' + heads.length + '" class="dim">' + empty + '</td></tr>') + '</tbody></table></div>';
    IR.tbl = tbl;
    IR.referenceHtml = (ref, sources, procedures) => {
        const B = ref.bleeding || {}, A = ref.antibiotics || {}, N = ref.fasting || {}, lo = B.low || {}, hi = B.high || {};
        const src = k => {
            const s = (sources || {})[k] || {};
            return '<p class="src-line">' + esc(s.source || '') + (s.verified_at ? ' · checked against the paper ' + esc(String(s.verified_at).slice(0, 10)) : ' · not yet checked against the paper') + '</p>';
        };
        return '<div class="h2">Bleeding risk and lab thresholds</div>' + src('bleeding') +
            tbl(['Category', 'Procedures', 'INR', 'Platelets', 'Labs', 'Blood thinners'], [
                ['Low', esc(B.low_risk_examples || ''), esc(lo.inrText || ''), 'Transfuse if under ' + esc(lo.plt), esc(lo.labs || ''), esc(lo.meds || '')],
                ['High', esc(B.high_risk_examples || ''), esc(hi.inrText || ''), 'Transfuse if under ' + esc(hi.plt), esc(hi.labs || ''), 'Hold as below']], '') +
            '<div class="h2">Holds before a high-risk procedure</div>' +
            tbl(['Drug', 'Hold', 'Restart'], Object.entries(B.holds_before_high_risk || {}).map(([m, h]) => [esc(m), esc(h.hold), esc(h.restart)]), '') +
            '<div class="h2">Antibiotic prophylaxis</div>' + src('antibiotics') + '<p class="src-line">' + esc(A.timing || '') + '</p>' +
            tbl(['Procedure', 'Routine prophylaxis', 'Agent', 'Note'], procedures.filter(x => x.bleeding_risk || x.custom).map(x => {
                const a = x.abx || {};
                return [esc(x.name) + (x.custom ? ' <span class="dim">(added by you)</span>' : ''), { yes: 'Yes', no: 'No', cond: 'Depends', na: 'No entry' }[a.k] || 'No entry',
                    esc(a.k === 'yes' || a.k === 'cond' ? a.agent || '' : ''), esc(a.note || '')];
            }), '') +
            '<div class="h2">Fasting before sedation</div>' + src('fasting') +
            tbl(['Intake', 'Minimum fast'], (N.rows || []).map(r => r.map(esc)), '');
    };
})();

// ==================== Settings › IR: procedures you added, guideline reference ====================
(() => {
    'use strict';
    const IR = window.FDIr;
    const { $, esc, call } = IR;
    const CONSENT = ['proc', 'purpose', 'benefit', 'chance', 'risks', 'options'];
    let rows = [];
    const current = () => rows.find(x => x.key === $('irProcSelect').value);
    const status = (msg, err) => { const el = $('irProcStatus'); el.textContent = msg || ''; el.className = 'status' + (err ? ' error' : ''); };
    function fill() {
        const x = current();
        $('irProcFields').hidden = !x;
        if (!x) return;
        const a = x.abx || {}, c = x.consent || {}, b = x.brief_op || {};
        $('irProcShort').value = x.short_name;
        $('irProcRisk').value = x.bleeding_risk || '';
        $('irProcCpt').value = x.suggested_cpt || '';
        $('irProcSed').value = x.default_sedation || 'Moderate';
        $('irProcAbxK').value = a.k || 'na';
        $('irProcAbxAgent').value = a.agent || '';
        $('irProcAbxNote').value = a.note || '';
        for (const k of CONSENT) $('irProcC_' + k).value = c[k] || '';
        $('irProcFindings').value = b.findings || '';
        $('irProcPost').value = (b.post_plan || []).join('\n');
        $('irProcRecontact').value = b.recontact_for || '';
        status('');
    }
    async function load() {
        try {
            const boot = await IR.ensureBoot();
            boot.procedures = (await call('/procedures')).procedures;
            $('irRefSettings').innerHTML = IR.referenceHtml(boot.reference, boot.reference_sources, boot.procedures);
            const keep = $('irProcSelect').value;
            rows = boot.procedures.filter(x => x.custom);
            $('irProcSed').innerHTML = boot.sedations.map(s => '<option>' + esc(s) + '</option>').join('');
            $('irProcSelect').innerHTML = rows.length
                ? rows.map(x => '<option value="' + esc(x.key) + '">' + esc(x.name) + (x.bleeding_risk ? '' : ' — not set yet') + '</option>').join('')
                : '<option value="">None yet — type a new procedure in the IR procedure box to add one</option>';
            $('irProcSelect').disabled = !rows.length;
            if (rows.some(x => x.key === keep)) $('irProcSelect').value = keep;
            fill();
        } catch (e) {
            $('irProcFields').hidden = true;
            $('irRefSettings').innerHTML = '<div class="irw-error" style="margin:0">' + esc(e.message) + '</div>';
        }
    }
    $('irProcSelect').addEventListener('change', fill);
    $('irProcSaveBtn').addEventListener('click', async () => {
        const x = current();
        if (!x) return;
        status('Saving…');
        try {
            const d = await call('/procedures/' + encodeURIComponent(x.key), 'PUT', {
                short_name: $('irProcShort').value, bleeding_risk: $('irProcRisk').value, suggested_cpt: $('irProcCpt').value,
                default_sedation: $('irProcSed').value,
                abx: { k: $('irProcAbxK').value, agent: $('irProcAbxAgent').value, note: $('irProcAbxNote').value },
                consent: Object.fromEntries(CONSENT.map(k => [k, $('irProcC_' + k).value])),
                brief_op: { findings: $('irProcFindings').value, recontact_for: $('irProcRecontact').value, post_plan: $('irProcPost').value.split('\n') }
            });
            rows = rows.map(r => (r.key === d.procedure.key ? d.procedure : r));
            await load();
            status('Saved — applies to the next note and Overview for patients with this procedure.');
        } catch (e) { status(e.message, true); }
    });
    document.addEventListener('fd:page', e => { if (e.detail.page === 'settings') load(); });
})();

// ==================== List tab ====================
// Every patient, sorted by status, with the brief summary that follows the
// filed data and the plan. "Copy all summaries" is the sign-out list.
(() => {
    'use strict';
    const IR = window.FDIr;
    const { $, esc, STATUS, ORDER, sClass } = IR;
    const host = $('irListView');
    const sorted = () => [...IR.patients].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
    function render() {
        const rows = sorted();
        host.innerHTML = `<div class="actions"><div class="head">Workup list <span class="sub">summaries follow each patient's filed data and status</span></div><span class="dim" style="font-size:12px">${IR.shift ? 'Shift ' + esc(IR.shiftLabel(IR.shift.shift_date)) : 'No shift'}</span><label class="all-toggle"><input type="checkbox" id="irListAll"${IR.showAll ? ' checked' : ''}>All patients</label><span class="sp"></span><button class="primary" data-act="copyall"${rows.length ? '' : ' disabled'}>Copy all summaries</button></div>
<div class="legend"><span><i style="background:var(--ok)"></i>Ready</span><span><i style="background:var(--amber)"></i>Pending</span><span><i style="background:#f2f2f2"></i>Indeterminate</span><span><i style="background:var(--bad)"></i>Deferred</span><span><i style="background:#8a8a8a"></i>Signed off</span></div>
<div class="card scroll"><table><thead><tr><th></th><th>Patient</th><th>Status</th><th>Brief summary</th><th></th></tr></thead><tbody>${rows.length ? rows.map(p =>
            `<tr><td class="stripe s-${sClass(p.status)}"></td><td class="num"><b>${esc(p.name)}</b><br><span style="color:var(--muted)">${esc(p.mrn || (p.deidentified ? 'de-identified' : '***'))}</span></td><td><span class="pill ${sClass(p.status)}">${STATUS[p.status]}</span>${p.complete ? '<br><span class="pill done" style="display:inline-block;margin-top:5px">✓ Done</span>' : ''}</td><td class="blurb">${esc(p.blurb)}</td><td><button class="ghost" data-open="${esc(p.id)}">Open</button></td></tr>`).join('')
            : `<tr><td></td><td colspan="4" class="dim">${IR.shift && !IR.showAll ? 'No patients on this shift. Turn on All patients to see earlier ones.' : 'No patients yet. File a paste on the Patients tab to start one.'}</td></tr>`}</tbody></table></div>`;
    }
    IR.views['ir-list'] = async () => { await IR.loadPatients(); render(); };
    host.addEventListener('change', async e => {
        if (e.target.id !== 'irListAll') return;
        IR.showAll = e.target.checked;
        try { await IR.loadPatients(); } catch (err) { showToast(err.message, 4000); }
        render();
    });
    host.addEventListener('click', async e => {
        const t = e.target.closest('button');
        if (!t) return;
        if (t.dataset.open) {
            try { await IR.openPatient(t.dataset.open); showPage('ir-patients'); }
            catch (err) { showToast(err.message, 4000); }
        } else if (t.dataset.act === 'copyall') {
            IR.copyText(sorted().map(p => p.blurb).join('\n\n'), 'Copied ' + IR.patients.length + (IR.patients.length === 1 ? ' summary' : ' summaries'));
        }
    });
})();

// ==================== Case log tab ====================
// Cases arrive on their own when a patient is ticked both "Procedure
// complete" and "I scrubbed in"; others are added by hand. The two
// reflections save as they are typed.
(() => {
    'use strict';
    const IR = window.FDIr;
    const { $, esc, call, today } = IR;
    const host = $('irCaseView');
    let cases = [], table = '';
    const opt = (v, sel) => '<option' + (v === sel ? ' selected' : '') + '>' + esc(v) + '</option>';
    const usToday = () => { const t = today(); return t.slice(5, 7) + '/' + t.slice(8, 10) + '/' + t.slice(0, 4); };
    function flash(msg, isError) {
        const f = $('irCaseFlash');
        if (!f) return showToast(msg, 3000);
        f.textContent = msg; f.classList.toggle('err', !!isError);
        clearTimeout(f._t); f._t = setTimeout(() => { f.textContent = ''; }, isError ? 5000 : 2400);
    }
    function render() {
        const roles = IR.boot.roles, names = IR.boot.procedures.map(x => x.name);
        const lastSite = (cases.find(c => c.site) || {}).site || '';
        host.innerHTML = `<div class="actions"><div class="head">Case log <span class="sub">${cases.length} case${cases.length === 1 ? '' : 's'}</span></div><span class="sp"></span><button class="primary" data-act="copycases"${cases.length ? '' : ' disabled'}>Copy as table</button></div>
<div class="card"><div class="head">Add a case by hand</div>
  <div class="grid">
    <label>Date<input id="irCaseDate" autocomplete="off" value="${usToday()}"></label>
    <label style="grid-column:span 2">Procedure<input id="irCaseProc" autocomplete="off" list="irCaseProcList" placeholder="Start typing"><datalist id="irCaseProcList">${names.map(n => `<option value="${esc(n)}">`).join('')}</datalist></label>
    <label>CPT<input id="irCaseCpt" autocomplete="off" placeholder="Fills for known procedures"></label>
    <label>Attending<input id="irCaseAtt" autocomplete="off"></label>
    <label>Role<select id="irCaseRole">${roles.map(r => opt(r, 'First assistant')).join('')}</select></label>
    <label>Site<input id="irCaseSite" autocomplete="off" value="${esc(lastSite)}"></label>
  </div>
  <div class="actions" style="margin-top:10px"><button class="ghost" data-act="addcase">Add case</button><span class="flash" id="irCaseFlash" role="status"></span></div>
  <p class="note-sm">Cases also arrive here on their own when you tick both “Procedure complete” and “I scrubbed in” on a patient.</p>
</div>
${cases.map(c => `<div class="case" data-case="${c.id}">
  <div class="top"><b>${esc(c.procedure_name)}</b><span class="meta">${esc(c.case_date)} · CPT ${esc(c.cpt || '***')} · Dr. ${esc(c.attending || '***')} · ${esc(c.patient_type)} · ${c.source === 'from_patient' ? 'From patient' : 'Manual'}</span><span class="sp" style="flex:1"></span>
    <input class="site" data-site="${c.id}" autocomplete="off" value="${esc(c.site)}" placeholder="Site" aria-label="Site"><select data-role="${c.id}" aria-label="Role">${roles.map(r => opt(r, c.role)).join('')}</select><button class="ghost" data-del="${c.id}">Remove</button></div>
  <div class="refl"><label>How the case went<textarea data-refl="${c.id}:went" autocomplete="off" placeholder="Access, what was hard, anything unexpected">${esc(c.went)}</textarea></label>
    <label>What I learned<textarea data-refl="${c.id}:learned" autocomplete="off" placeholder="What to do the same or differently next time">${esc(c.learned)}</textarea></label></div>
</div>`).join('')}
<p class="note-sm">CPT codes are suggestions from the procedure library. Check them before entering a case in the ACGME log.</p>`;
    }
    async function load() {
        const d = await call('/cases');
        cases = d.cases; table = d.table;
    }
    IR.views['ir-case-log'] = async () => {
        await flushAll();
        IR.boot.procedures = (await call('/procedures')).procedures;
        await load();
        render();
    };

    // One pending save per case, so typing in both boxes sends one request
    const timers = new Map();
    const body = id => {
        const el = host.querySelector('[data-case="' + id + '"]');
        return el ? {
            role: el.querySelector('[data-role]').value, site: el.querySelector('[data-site]').value,
            went: el.querySelector('[data-refl$=":went"]').value, learned: el.querySelector('[data-refl$=":learned"]').value
        } : null;
    };
    function save(id) {
        clearTimeout((timers.get(id) || {}).t);
        const b = body(id);
        timers.delete(id);
        if (!b) return Promise.resolve();
        const c = cases.find(x => String(x.id) === String(id));
        if (c) Object.assign(c, b);
        return call('/cases/' + id, 'PUT', b).catch(e => flash('Could not save the case: ' + e.message, true));
    }
    function queue(id, wait) {
        clearTimeout((timers.get(id) || {}).t);
        timers.set(id, { t: setTimeout(() => save(id), wait) });
    }
    const flushAll = () => Promise.all([...timers.keys()].map(save));

    host.addEventListener('input', e => {
        const t = e.target;
        if (t.dataset.refl) return queue(t.dataset.refl.split(':')[0], 800);
        if (t.dataset.site) return queue(t.dataset.site, 800);
        if (t.id === 'irCaseProc') {
            const lib = IR.boot.procedures.find(x => x.name.toLowerCase() === t.value.trim().toLowerCase());
            if (lib && !$('irCaseCpt').value) $('irCaseCpt').value = lib.suggested_cpt || '';
        }
    });
    host.addEventListener('change', e => { if (e.target.dataset.role) save(e.target.dataset.role); });
    host.addEventListener('click', async e => {
        const t = e.target.closest('button');
        if (!t || t.disabled) return;
        if (t.dataset.del) {
            const c = cases.find(x => String(x.id) === t.dataset.del);
            if (c && (c.went || c.learned) && !confirm('Remove this case and what you wrote about it?')) return;
            clearTimeout((timers.get(t.dataset.del) || {}).t); timers.delete(t.dataset.del);
            try {
                await call('/cases/' + t.dataset.del, 'DELETE');
                await flushAll(); await load(); render();
            } catch (err) { flash(err.message, true); }
            return;
        }
        if (t.dataset.act === 'copycases') {
            await flushAll();
            try { await load(); } catch (err) { /* copy what is on screen */ }
            return IR.copyText(table, 'Case log copied as a table');
        }
        if (t.dataset.act === 'addcase') {
            const name = $('irCaseProc').value.trim();
            if (!name) return flash('Enter the procedure', true);
            t.disabled = true;
            try {
                await flushAll();
                const d = await call('/cases', 'POST', {
                    date: $('irCaseDate').value, procedure: name, cpt: $('irCaseCpt').value, attending: $('irCaseAtt').value,
                    role: $('irCaseRole').value, site: $('irCaseSite').value, today: today()
                });
                IR.boot.procedures = (await call('/procedures')).procedures;
                await load(); render();
                flash(d.procedure_created ? 'Added, and the procedure is saved for next time' : 'Added');
            } catch (err) { flash(err.message, true); t.disabled = false; }
        }
    });
    document.addEventListener('fd:page', () => { flushAll(); });
    window.addEventListener('pagehide', () => { flushAll(); });
})();

// ==================== Workbook tab ====================
// Read-only views over what the IR side stores. Text is shown as stored —
// tokens in place of identifiers — and patients by record number. The one
// action here is "De-identify this patient", which cannot be undone.
(() => {
    'use strict';
    const IR = window.FDIr;
    const { $, esc, call, STATUS, sClass, tbl } = IR;
    const host = $('irBookView');
    const SHEETS = [['raw', 'Raw inputs'], ['patients', 'Patients'], ['plans', 'Plan history'], ['notes', 'Note versions'], ['feedback', 'Feedback'],
        ['procs', 'Procedures'], ['templates', 'Templates'], ['reference', 'Guideline reference']];
    let sheet = 'raw', book = null, confirming = null;
    const when = r => IR.whenText(r.at, r.month);
    const mono = text => '<div class="mono" style="margin:0;max-height:90px">' + esc(text) + '</div>';
    const pill = s => '<span class="pill ' + sClass(s) + '">' + STATUS[s] + '</span>';
    const idCounts = c => Object.entries(c || {}).map(([k, n]) => n + ' ' + k.toLowerCase()).join(', ');

    function body() {
        const B = book;
        if (sheet === 'raw') return tbl(['Filed', 'Record', 'Slot', 'Chars', 'Identifiers replaced', 'Stored text (de-identified)'],
            B.raw.map(r => [esc(when(r)), esc(r.record_no), esc(r.slot), Number(r.chars).toLocaleString(), esc(idCounts(r.id_counts)), mono(r.text_redacted)]),
            'Nothing filed yet. Every paste is stored here as the model received it.');
        if (sheet === 'patients') return tbl(['Record', 'Consulted', 'Shift', 'Service', 'Procedure', 'Bleeding risk', 'Status', 'Complete', 'Scrubbed', 'Sources', 'Open items', ''],
            B.patients.map(p => [esc(p.record_no), esc(p.consulted || IR.monthLabel(p.consult_month)), esc(p.shift_date ? IR.shiftLabel(p.shift_date) : IR.monthLabel(p.shift_month)), esc(p.service), esc(p.procedure), esc(p.bleeding_risk), pill(p.status),
                p.complete ? 'Yes' : '', p.scrubbed_in ? 'Yes' : '', p.sources, p.open_items,
                p.deidentified ? '<span class="pill deid">De-identified</span>' : '<button class="ghost" data-deid="' + esc(p.id) + '" data-rec="' + esc(p.record_no) + '">De-identify this patient</button>']),
            'No patients yet.') +
            (confirming ? `<div class="banner warn" id="irDeidBox" style="margin-top:12px">
<b>De-identify ${esc(confirming.rec)}?</b> This removes the stored name, MRN, date of birth and accession number for this patient, and the key to every identifier in their pastes, notes, Overview, chat and case log. The text stays, with tokens such as [NAME_1] where the identifiers were. Nothing else is deleted. <b>This cannot be undone.</b>
<div class="actions" style="margin-top:10px"><label style="font-size:12.5px">Type ${esc(confirming.rec)} to confirm <input id="irDeidInput" autocomplete="off" style="width:110px;margin-left:6px"></label><button class="ghost danger" data-act="deid-go">De-identify</button><button class="ghost" data-act="deid-cancel">Cancel</button><span class="flash err" id="irDeidFlash"></span></div></div>` : '') +
            '<p class="note-sm">Names, MRNs and phone numbers are not in this sheet. Each patient’s identifiers are kept once, encrypted, and are never sent to a model; this sheet shows the record number instead. Dates are stored encrypted too, with only the month kept in the clear, so a de-identified patient shows a month where a date was.</p>';
        if (sheet === 'plans') return tbl(['When', 'Record', 'Status', 'Procedure', 'Procedure day', 'Changed by'],
            B.plans.map(r => [esc(when(r)), esc(r.record_no), pill(r.status), esc(r.procedure),
                r.day_offset === null ? '' : 'day ' + (r.day_offset >= 0 ? '+' : '') + r.day_offset, esc({ paste: 'paste', status_button: 'status button', by_hand: 'by hand', carry_over: 'carried over to a new shift' }[r.via] || r.via)]),
            'No plan changes yet.') + '<p class="note-sm">The procedure day is counted from the consult date, so no calendar date is kept here.</p>';
        if (sheet === 'notes') return tbl(['When', 'Record', 'Document', 'Version', 'Event', 'Template', 'Lines you changed', 'Stored text (de-identified)'],
            B.notes.map(r => [esc(when(r)), esc(r.record_no), esc(r.doc), r.version, esc(r.event === 'copied' ? 'Copied' : r.event), r.template_version ? 'v' + r.template_version : '',
                r.lines_changed + ' of ' + r.lines_total, mono(r.text_redacted)]),
            'No versions yet. A version is stored each time you copy a note.');
        if (sheet === 'feedback') return tbl(['When', 'Record', 'Kind', 'Suggestion (de-identified)', 'Rating', 'Your note', 'Read'],
            B.feedback.map(r => [esc(when(r)), esc(r.record_no), esc({ red_flag: 'Red flag', need: 'Need', pending: 'Pending' }[r.kind] || r.kind), esc(r.suggestion_redacted),
                r.rating === 'up' ? '👍 Useful' : r.rating === 'down' ? '👎 Not useful' : '', esc(r.note_redacted), r.read ? 'Yes' : '']),
            'Nothing yet. Open the … on any suggested bullet in a patient’s Overview.') +
            '<p class="note-sm">Recent ratings and notes are fed back into the prompt that writes the Overview, so bullets you keep marking “Not useful” stop appearing.</p>';
        if (sheet === 'procs') return tbl(['Procedure', 'Short name', 'Times used', 'Bleeding risk', 'Suggested CPT', 'Source'],
            B.procedures.map(x => [esc(x.name), esc(x.short_name), x.use_count, x.bleeding_risk || '<span class="dim">not set</span>', esc(x.suggested_cpt),
                x.custom ? 'Added by you ' + esc(new Date(x.created_at).toLocaleDateString()) : 'Built in']), 'No procedures yet.') +
            '<p class="note-sm">Suggestions everywhere are ordered by this count. A procedure counts as used when it is set on a patient, read from a pasted plan, or logged as a case. Procedures you added are edited under Settings › IR.</p>';
        if (sheet === 'templates') return tbl(['Template', 'Version', 'Updated', 'Section order', 'Style rules'],
            B.templates.map(t => ['<b>' + esc(t.name) + '</b>', 'v' + t.version + (t.history.length ? '<br><span class="dim">' + t.history.length + ' earlier kept</span>' : ''),
                esc(t.updated_at ? new Date(t.updated_at).toLocaleDateString() : ''), mono(t.body), mono(t.style_rules || '')]), '') +
            '<p class="note-sm">Each stored note version records the template version it was built from, so a later template change can be judged against the edits you made before and after it. Templates are edited under Settings › IR.</p>';
        return IR.referenceHtml(B.reference, B.reference_sources, B.procedures);
    }
    function render() {
        const n = { raw: book.counts.raw, notes: book.counts.notes, feedback: book.counts.feedback };
        host.innerHTML = `<div class="head">IR workbook <span class="sub">what the backend keeps, separate from the DR data</span></div>
<div class="sheets otabs">${SHEETS.map(([k, t]) => `<button class="otab${k === sheet ? ' active' : ''}" data-sheet="${k}">${t}${k in n ? ' (' + n[k] + ')' : ''}</button>`).join('')}</div>
<div class="card">${body()}</div>`;
    }
    IR.views['ir-workbook'] = async () => { book = await call('/workbook'); render(); };
    host.addEventListener('click', async e => {
        const t = e.target.closest('button');
        if (!t || t.disabled) return;
        if (t.dataset.sheet) { sheet = t.dataset.sheet; confirming = null; return render(); }
        if (t.dataset.deid) { confirming = { id: t.dataset.deid, rec: t.dataset.rec }; render(); $('irDeidInput').focus(); $('irDeidBox').scrollIntoView({ block: 'nearest' }); return; }
        if (t.dataset.act === 'deid-cancel') { confirming = null; return render(); }
        if (t.dataset.act === 'deid-go') {
            const typed = $('irDeidInput').value.trim().toUpperCase();
            if (typed !== confirming.rec) { $('irDeidFlash').textContent = 'Type ' + confirming.rec + ' exactly to confirm.'; return; }
            t.disabled = true;
            try {
                const d = await call('/patients/' + confirming.id + '/deidentify', 'POST', { confirm: confirming.rec });
                const id = confirming.id;
                confirming = null;
                // Anything on screen for this patient is now out of date
                if (IR.sel === id) { IR.sel = null; IR.patient = null; }
                await IR.loadPatients();
                book = await call('/workbook');
                render();
                showToast(d.record_no + ' de-identified', 3000);
                document.dispatchEvent(new CustomEvent('fd:ir-patient'));
            } catch (err) { $('irDeidFlash').textContent = err.message; t.disabled = false; }
        }
    });
    host.addEventListener('keydown', e => {
        if (e.target.id !== 'irDeidInput') return;
        if (e.key === 'Enter') { e.preventDefault(); host.querySelector('[data-act=deid-go]').click(); }
        if (e.key === 'Escape') { confirming = null; render(); }
    });
})();
