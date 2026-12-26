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
    const STATUS = { ready: 'Ready', pending: 'Pending', deferred: 'Deferred', signed_off: 'Signed off' };
    const ORDER = ['ready', 'pending', 'deferred', 'signed_off'];
    const sClass = s => (s === 'signed_off' ? 'signedoff' : s);

    const IR = {
        boot: null,            // { procedures, reference, outputs, statuses, sedations, roles }
        patients: [],          // light rows for the rail, the List and the chat dropdown
        sel: null,             // id of the open patient
        patient: null,         // the open patient, in full
        views: {}              // tab → render function, filled in by each section below
    };
    window.FDIr = IR;

    const call = (path, method, body) => api('/api/ir' + path, method ? { method, body: body || {} } : {});
    async function ensureBoot() {
        if (!IR.boot) IR.boot = await call('/bootstrap');
        return IR.boot;
    }
    async function loadPatients() {
        IR.patients = (await call('/patients')).patients || [];
        if (IR.sel && !IR.patients.some(p => p.id === IR.sel)) { IR.sel = null; IR.patient = null; }
        return IR.patients;
    }
    const byOpened = () => [...IR.patients].sort((a, b) => new Date(b.last_opened_at) - new Date(a.last_opened_at));
    // Open a patient everywhere at once: the Patients tab, the chat, the rail
    async function openPatient(id, { touch = true } = {}) {
        const d = await call('/patients/' + encodeURIComponent(id) + (touch ? '?open=1' : ''));
        IR.sel = d.patient.id;
        IR.patient = d.patient;
        const row = IR.patients.find(p => p.id === IR.sel);
        if (row && touch) row.last_opened_at = d.patient.last_opened_at;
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
    Object.assign(IR, { call, ensureBoot, loadPatients, openPatient, ensureOpen, byOpened, copyText, today, STATUS, ORDER, sClass, esc, $ });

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
    let chatBusy = false;
    const provider = {
        sub: 'also sees the list, the schedule and recent pastes',
        selectLabel: 'Patient for this chat',
        placeholder: 'Ask a question',
        async options() {
            await loadPatients();
            if (!IR.patients.length) return { html: '<option value="">No patients yet</option>', value: '', disabled: true };
            if (!IR.sel) await ensureOpen();
            return {
                html: byOpened().map(p => '<option value="' + esc(p.id) + '">' + esc(p.name + ' · ' + STATUS[p.status]) + '</option>').join(''),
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
