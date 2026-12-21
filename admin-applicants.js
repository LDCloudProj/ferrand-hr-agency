/* =====================================================================
   Applicant tracking module for the staff dashboard (admin.html)

   Loaded after the main dashboard script and reuses its shared helpers:
   sb, escapeHtml, icon, cellLabel, nameOf, staffProfiles, appsCache,
   jobsCache, matchesSearch, setUpSearch.
   It does not change any existing behavior: it starts on its own when a
   session begins (sb.auth.onAuthStateChange) and only adds new tabs,
   panels and a "Create profile" button to rows of the Applications tab.

   Security: Row Level Security in Supabase is the real protection.
   Owner-only screens are also hidden and guarded here for clarity.
   Every database value placed into HTML goes through escapeHtml().
   ===================================================================== */
(() => {
  'use strict';

  const TZ = 'Asia/Manila';
  const BUCKET = 'applicant-docs';
  const PAGE_SIZE = 1000;
  const $ = id => document.getElementById(id);
  const esc = escapeHtml;

  const STATUS_LABEL = { not_started: 'Not started', pending: 'Pending', done: 'Done' };
  const NOTE_CATEGORY = { general: 'General', missing_requirement: 'Missing requirement', reminder: 'Reminder', issue: 'Issue' };
  const APPLICANT_CATEGORY = { domestic_helper: 'Domestic Helper', skilled_worker: 'Skilled / Professional' };
  const DOC_TYPES = { cv: 'CV', passport: 'Passport copy', medical: 'Medical result', nbi: 'NBI clearance', contract: 'Contract', owwa: 'OWWA', oec: 'OEC', visa: 'Visa', ticket: 'Ticket', other: 'Other' };

  // Edit form for each step item, keyed by item key. doneLabel names the
  // item's main date (stored in done_on); fields are stored in details.
  const ITEM_FORMS = {
    applied:       { icon: 'user',     doneLabel: 'Date applied', fields: [] },
    documents:     { icon: 'file',     doneLabel: 'Date completed', fields: [{ k: 'checklist', label: 'Checklist note', type: 'textarea', placeholder: 'e.g. NBI clearance, PSA birth certificate, diploma...' }] },
    medical:       { icon: 'heart',    doneLabel: 'Date cleared', fields: [
                     { k: 'clinic', label: 'Clinic', type: 'text' },
                     { k: 'exam_date', label: 'Exam date', type: 'date' },
                     { k: 'result', label: 'Result', type: 'select', options: ['Pending', 'Fit', 'Unfit'] },
                     { k: 'expiry_date', label: 'Expiry date', type: 'date' }] },
    pdos:          { icon: 'award',    doneLabel: 'PDOS date', fields: [] },
    biometric:     { icon: 'user',     doneLabel: 'Biometric date', fields: [] },
    contract:      { icon: 'file',     doneLabel: 'Contract date', fields: [] },
    owwa:          { icon: 'users',    doneLabel: 'OWWA date', fields: [
                     { k: 'membership_no', label: 'Membership no. (optional)', short: 'Membership no.', type: 'text' },
                     { k: 'validity', label: 'Valid until', type: 'date' }] },
    oec:           { icon: 'passport', doneLabel: 'OEC date', fields: [] },
    visa_stamping: { icon: 'passport', doneLabel: 'Stamping date', fields: [] },
    ticket:        { icon: 'tag',      doneLabel: 'Date issued', fields: [
                     { k: 'airline', label: 'Airline (optional)', short: 'Airline', type: 'text' },
                     { k: 'flight_date', label: 'Flight date', type: 'date' }] },
    flight:        { icon: 'plane',    doneLabel: 'Departure date', fields: [] }
  };
  const DEFAULT_FORM = { icon: 'clipboard', doneLabel: 'Date', fields: [{ k: 'note', label: 'Note', type: 'textarea' }] };
  const formFor = key => ITEM_FORMS[key] || DEFAULT_FORM;

  // ---- State ----
  const S = {
    userId: null, isStaff: false, isOwner: false, ready: false, channel: null,
    tracks: [], paymentTypes: [], applicants: [], items: [], payments: [], notes: [], activity: [],
    itemIdx: new Map(), itemByKey: new Map(), prog: new Map(), paid: new Map(), pinned: new Map(),
    stage: 'all', ovTrack: null, profileId: null, profileActivity: [], profileDocs: [], showAllNotes: false,
    itemCtx: null, noteEditId: null, voidId: null, replacePath: null, editCtx: null,
    drafts: {}, newTrack: null
  };

  // ---- Dates (Asia/Manila) and money ----
  const today = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
  const dayOf = iso => iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ }) : null;
  const utc = d => new Date(String(d).slice(0, 10) + 'T00:00:00Z');
  function fmtDate(d, opts){
    if (!d) return '—';
    const dt = utc(d);
    if (isNaN(dt)) return '—';
    return dt.toLocaleDateString('en-US', Object.assign({ month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }, opts));
  }
  const fmtDateTime = iso => iso ? new Date(iso).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
  function addDays(d, n){ const dt = utc(d); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); }
  function addMonths(d, n){ const dt = utc(d); dt.setUTCMonth(dt.getUTCMonth() + n); return dt.toISOString().slice(0, 10); }
  const daysBetween = (a, b) => Math.round((utc(b) - utc(a)) / 86400000);
  const toCents = v => Math.round(Number(v || 0) * 100);
  function peso(cents){
    const value = (cents || 0) / 100;
    const whole = Number.isInteger(value);
    return '₱' + value.toLocaleString('en-PH', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
  }
  function fileSize(bytes){
    if (!bytes && bytes !== 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  // ---- Small helpers ----
  const norm = v => String(v ?? '').trim().toLowerCase();
  const clean = v => { const s = String(v ?? '').trim(); return s === '' ? null : s; };
  const staffName = id => id ? nameOf(id) : '—';
  function initials(name){
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }
  function debounce(fn, ms){ let t; return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); }; }
  function truncate(text, n){ const s = String(text || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  const statusPill = (status, label) => `<span class="pill status-pill status-${esc(status)}">${esc(label || STATUS_LABEL[status] || status)}</span>`;
  function slugify(text){
    return String(text || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'step';
  }

  const MY_MODALS = ['apEditModal', 'apPickModal', 'apItemModal', 'apPayModal', 'apVoidModal', 'apNoteModal', 'apListModal'];
  function showModal(id){
    $(id).style.display = 'flex';
    const first = $(id).querySelector('input:not([type=hidden]):not([readonly]):not([type=checkbox]), select, textarea');
    if (first) setTimeout(() => first.focus(), 30);
  }
  const hideModal = id => { $(id).style.display = 'none'; };
  // Run an async save once at a time per form, with its submit button disabled.
  async function withBusy(form, fn){
    const btn = form.querySelector('[type=submit]');
    if (btn && btn.disabled) return;
    if (btn) btn.disabled = true;
    try { await fn(); } finally { if (btn) btn.disabled = false; }
  }

  // ---- Data loading ----
  async function fetchAll(table, order){
    const rows = [];
    for (let from = 0; ; from += PAGE_SIZE){
      const { data, error } = await order(sb.from(table).select('*')).range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < PAGE_SIZE) break;
    }
    return rows;
  }
  const LOADERS = {
    processing_tracks:    async () => { S.tracks = await fetchAll('processing_tracks', q => q.order('sort_order').order('id')); },
    payment_types:        async () => { S.paymentTypes = await fetchAll('payment_types', q => q.order('sort_order').order('name')); },
    applicants:           async () => { S.applicants = await fetchAll('applicants', q => q.order('created_at', { ascending: false }).order('id')); },
    applicant_step_items: async () => { S.items = await fetchAll('applicant_step_items', q => q.order('id')); },
    applicant_payments:   async () => { S.payments = await fetchAll('applicant_payments', q => q.order('paid_on', { ascending: false }).order('created_at', { ascending: false }).order('id')); },
    applicant_notes:      async () => { S.notes = await fetchAll('applicant_notes', q => q.order('created_at', { ascending: false }).order('id')); },
    applicant_activity:   async () => {
      const { data, error } = await sb.from('applicant_activity').select('*').order('created_at', { ascending: false }).limit(300);
      if (error) throw error;
      S.activity = data || [];
    }
  };

  async function loadProfileActivity(){
    if (!S.profileId) return;
    const id = S.profileId;
    const { data, error } = await sb.from('applicant_activity').select('*').eq('applicant_id', id).order('created_at', { ascending: false }).limit(200);
    if (S.profileId !== id) return;
    S.profileActivity = error ? [] : (data || []);
  }
  async function loadProfileDocs(){
    if (!S.profileId) return;
    const id = S.profileId;
    const { data, error } = await sb.storage.from(BUCKET).list(id, { limit: 100, sortBy: { column: 'created_at', order: 'desc' } });
    if (S.profileId !== id) return;
    S.profileDocs = error ? [] : (data || []).filter(f => f.name && !f.name.startsWith('.') && f.id);
  }

  // ---- Activity log ----
  async function logActivity(applicantId, action, details){
    const { error } = await sb.from('applicant_activity').insert({ applicant_id: applicantId, action, details: details || {} });
    if (error) console.warn('Could not write activity log:', error.message);
  }

  // ---- Tracks and progress ----
  const activeTracks = () => S.tracks.filter(t => t.active);
  const trackById = id => S.tracks.find(t => t.id === id) || null;
  const stepsOf = track => (track && Array.isArray(track.steps)) ? track.steps : [];
  function matchTrack(category, destination){
    return activeTracks().find(t => {
      const a = t.applies_to || {};
      return (a.categories || []).map(norm).includes(norm(category)) && (a.destinations || []).map(norm).includes(norm(destination));
    }) || null;
  }
  // The track for a category + destination; if none matches, the first active
  // track (Track A) is used and flagged for the owner to confirm.
  function autoTrack(category, destination){
    const match = matchTrack(category, destination);
    if (match) return { track: match, review: false };
    return { track: activeTracks()[0] || null, review: true };
  }

  function indexItems(){
    S.itemIdx = new Map();
    S.itemByKey = new Map();
    for (const r of S.items){
      S.itemIdx.set(r.applicant_id + '|' + r.step_key + '|' + r.item_key, r);
      const k = r.applicant_id + '|' + r.item_key;
      const prev = S.itemByKey.get(k);
      if (!prev || String(r.updated_at) > String(prev.updated_at)) S.itemByKey.set(k, r);
    }
  }
  // Exact (step, item) row first; otherwise the same item recorded under
  // another step (for example after the applicant's track was changed).
  const itemRow = (aid, stepKey, itemKey) => S.itemIdx.get(aid + '|' + stepKey + '|' + itemKey) || S.itemByKey.get(aid + '|' + itemKey) || null;

  function progressOf(a){
    const track = trackById(a.track_id);
    let done = 0;
    let since = null;
    const states = stepsOf(track).map(step => {
      const items = (step.items || []).map(it => {
        const row = itemRow(a.id, step.key, it.key);
        return { key: it.key, label: it.label, row, status: row ? row.status : 'not_started' };
      });
      const complete = items.length > 0 && items.every(i => i.status === 'done');
      if (complete) done++;
      const dates = [];
      for (const i of items){
        if (i.status !== 'done') continue;
        const d = i.row.done_on || dayOf(i.row.updated_at);
        dates.push(d);
        if (!since || d > since) since = d;
      }
      dates.sort();
      return { step, items, complete, date: complete ? (dates[dates.length - 1] || null) : null };
    });
    const find = key => { for (const s of states) for (const i of s.items) if (i.key === key) return i; return null; };
    const flight = find('flight');
    const ticket = find('ticket');
    const deployed = flight ? flight.status === 'done' : a.status === 'deployed';
    const deployedOn = deployed && flight && flight.row ? (flight.row.done_on || dayOf(flight.row.updated_at)) : null;
    const forDeployment = !deployed && a.status !== 'withdrawn' && ((ticket && ticket.status === 'done') || !!a.flight_date);
    const currentIdx = states.findIndex(s => !s.complete);
    return {
      track, states, done, total: states.length, currentIdx,
      current: currentIdx >= 0 ? states[currentIdx] : null,
      deployed, deployedOn, forDeployment, since: since || dayOf(a.created_at)
    };
  }

  function stageOf(a, p){
    if (a.status === 'withdrawn') return { label: 'Withdrawn', cls: 'stage-withdrawn' };
    if (p.deployed) return { label: 'Deployed', cls: 'stage-deployed' };
    if (!p.total) return { label: 'No track', cls: 'stage-early' };
    if (!p.current) return { label: 'Completed', cls: 'stage-ready' };
    if (p.forDeployment && p.current.items.some(i => i.key === 'flight')) return { label: 'For Deployment', cls: 'stage-ready' };
    return { label: p.current.step.label, cls: p.currentIdx <= 1 ? 'stage-early' : 'stage-mid' };
  }
  const stagePill = st => `<span class="pill stage-pill ${st.cls}">${esc(st.label)}</span>`;

  function derive(){
    indexItems();
    S.prog = new Map(S.applicants.map(a => [a.id, progressOf(a)]));
    S.paid = new Map();
    for (const p of S.payments){
      if (p.voided) continue;
      S.paid.set(p.applicant_id, (S.paid.get(p.applicant_id) || 0) + toCents(p.amount));
    }
    S.pinned = new Map();
    for (const n of S.notes){
      if (!n.pinned) continue;
      if (!S.pinned.has(n.applicant_id)) S.pinned.set(n.applicant_id, []);
      S.pinned.get(n.applicant_id).push(n);
    }
  }
  const applicantById = id => S.applicants.find(a => a.id === id) || null;

  // ---- Applicants list ----
  // Step labels across all active tracks, merged in processing order.
  function stageLabels(){
    const order = [];
    for (const t of activeTracks()){
      let prev = null;
      for (const step of stepsOf(t)){
        if (!order.includes(step.label)) order.splice(prev === null ? 0 : order.indexOf(prev) + 1, 0, step.label);
        prev = step.label;
      }
    }
    return order;
  }

  function renderStageFilters(){
    const options = [['all', 'All'], ...stageLabels().map(l => ['step:' + l, l]), ['for_deployment', 'For Deployment'], ['deployed', 'Deployed'], ['withdrawn', 'Withdrawn']];
    if (!options.some(([v]) => v === S.stage)) S.stage = 'all';
    $('apStageFilters').innerHTML = options.map(([value, label]) =>
      `<button type="button" class="at-pill-btn" data-stage="${esc(value)}" aria-pressed="${value === S.stage}">${esc(label)}</button>`).join('');
  }

  function fillSelect(sel, options, allLabel){
    const current = sel.value;
    sel.innerHTML = `<option value="">${esc(allLabel)}</option>` + options.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
    if ([...sel.options].some(o => o.value === current)) sel.value = current;
  }
  function renderDropdowns(){
    const uniq = key => [...new Set(S.applicants.map(a => clean(a[key])).filter(Boolean))].sort((x, y) => x.localeCompare(y));
    fillSelect($('apFilterDestination'), uniq('destination').map(v => [v, v]), 'All');
    fillSelect($('apFilterPosition'), uniq('position').map(v => [v, v]), 'All');
    const staffIds = [...new Set([...Object.keys(staffProfiles), ...S.applicants.map(a => a.assigned_staff).filter(Boolean)])];
    fillSelect($('apFilterStaff'), [['__none', 'Unassigned'], ...staffIds.map(id => [id, nameOf(id)]).sort((x, y) => x[1].localeCompare(y[1]))], 'All');
    fillSelect($('apFilterTrack'), S.tracks.map(t => [t.id, t.name]), 'All');
  }

  function stageMatch(a, p){
    const s = S.stage;
    if (s === 'withdrawn') return a.status === 'withdrawn';
    if (a.status === 'withdrawn') return false;
    if (s === 'all') return true;
    if (s === 'deployed') return p.deployed;
    if (s === 'for_deployment') return p.forDeployment;
    if (s.startsWith('step:')) return !p.deployed && !!p.current && p.current.step.label === s.slice(5);
    return true;
  }

  function filteredApplicants(){
    const dest = $('apFilterDestination').value;
    const pos = $('apFilterPosition').value;
    const staff = $('apFilterStaff').value;
    const track = $('apFilterTrack').value;
    return S.applicants.filter(a => {
      const p = S.prog.get(a.id);
      if (!stageMatch(a, p)) return false;
      if (dest && clean(a.destination) !== dest) return false;
      if (pos && clean(a.position) !== pos) return false;
      if (staff === '__none' ? !!a.assigned_staff : (staff && a.assigned_staff !== staff)) return false;
      if (track && a.track_id !== track) return false;
      return matchesSearch('apSearch', [a.full_name, a.contact, a.email, a.position, a.employer, a.destination]);
    });
  }

  function rowHtml(a){
    const p = S.prog.get(a.id);
    const pct = p.total ? Math.round(p.done / p.total * 100) : 0;
    const pinned = (S.pinned.get(a.id) || []).length;
    return `
      <tr class="at-row" data-id="${esc(a.id)}">
        <td class="cell-main"><div class="at-main"><span class="initials" aria-hidden="true">${esc(initials(a.full_name))}</span><div class="at-who">
          <button type="button" class="at-name-btn" data-open="${esc(a.id)}">${esc(a.full_name)}</button>
          ${a.contact ? `<span class="sub-line">${icon('phone')}<span>${esc(a.contact)}</span></span>` : ''}
          ${a.email ? `<span class="sub-line">${icon('mail')}<span>${esc(a.email)}</span></span>` : ''}
        </div></div></td>
        <td class="cell-row cell-first">${cellLabel('briefcase', 'Position')}<span>${esc(a.position || '—')}</span></td>
        <td class="cell-row">${cellLabel('pin', 'Destination')}<span>${esc(a.destination || '—')}${a.employer ? `<span class="sub-text">${esc(a.employer)}</span>` : ''}</span></td>
        <td class="cell-status">${stagePill(stageOf(a, p))}</td>
        <td class="cell-row">${cellLabel('check', 'Progress')}<span class="progress-cell"><span class="progress" aria-hidden="true"><span style="width:${pct}%"></span></span><span>${p.done}/${p.total}<span class="visually-hidden"> steps completed</span></span></span></td>
        <td class="cell-row">${cellLabel('coins', 'Total paid')}<strong class="nowrap">${esc(peso(S.paid.get(a.id) || 0))}</strong></td>
        <td class="cell-row">${cellLabel('calendar', 'Flight date')}<span class="nowrap">${esc(fmtDate(a.flight_date))}</span></td>
        <td class="cell-row">${cellLabel('user', 'Assigned staff')}<span>${esc(staffName(a.assigned_staff))}</span></td>
        <td class="cell-row">${cellLabel('pushpin', 'Pinned notes')}${pinned ? `<span class="pin-count">${icon('pushpin')}${pinned}<span class="visually-hidden"> pinned</span></span>` : '<span>—</span>'}</td>
        <td class="at-chevron">${icon('chevron-right')}</td>
      </tr>`;
  }

  function renderList(){
    if (!S.ready) return;
    const tbody = $('apTableBody');
    const list = filteredApplicants();
    $('apCount').textContent = `Showing ${list.length} of ${S.applicants.length} applicants`;
    if (!S.applicants.length){ tbody.innerHTML = `<tr class="empty-row"><td colspan="10" class="empty-note">No applicant profiles yet. Use "New applicant" or "Create profile from application".</td></tr>`; return; }
    if (!list.length){ tbody.innerHTML = `<tr class="empty-row"><td colspan="10" class="empty-note">No applicants match your filters.</td></tr>`; return; }
    tbody.innerHTML = list.map(rowHtml).join('');
  }

  // ---- Applicant profile ----
  function openProfile(id){
    if (!applicantById(id)) return;
    S.profileId = id;
    S.showAllNotes = false;
    S.profileActivity = [];
    S.profileDocs = [];
    $('apNoteForm').reset();
    $('apDocForm').reset();
    $('apDocStatus').textContent = '';
    $('apListView').hidden = true;
    $('apProfileView').hidden = false;
    $('applicantsPanel').classList.add('is-profile');
    const tab = document.querySelector('.tab-btn[data-tab="applicantsPanel"]');
    if (!$('applicantsPanel').classList.contains('active') && tab) tab.click();
    renderProfile();
    window.scrollTo({ top: $('applicantsPanel').getBoundingClientRect().top + window.scrollY - 16 });
    Promise.all([loadProfileActivity(), loadProfileDocs()]).then(() => { renderActivity(); renderDocuments(); });
  }
  function closeProfile(){
    S.profileId = null;
    $('apProfileView').hidden = true;
    $('apListView').hidden = false;
    $('applicantsPanel').classList.remove('is-profile');
    renderList();
  }

  function renderProfile(){
    if (!S.profileId) return;
    const a = applicantById(S.profileId);
    if (!a){ closeProfile(); return; }
    const p = S.prog.get(a.id);
    renderHeader(a, p);
    renderProgress(a, p);
    renderNotes(a);
    renderRequirements(a, p);
    renderPayments(a);
    renderDeployment(a, p);
    renderActivity();
    renderDocuments();
  }

  const infoLine = (ic, text) => `<div class="ph-line">${icon(ic)}<span>${esc(text)}</span></div>`;
  function renderHeader(a, p){
    const pins = S.pinned.get(a.id) || [];
    $('apHeader').innerHTML = `
      <div class="ph">
        <span class="initials initials-lg" aria-hidden="true">${esc(initials(a.full_name))}</span>
        <div class="ph-col">
          <h2>${esc(a.full_name)}</h2>
          ${a.position ? `<div class="ph-position">${esc(a.position)}</div>` : ''}
          ${a.employer ? infoLine('building', a.employer) : ''}
          ${a.destination ? infoLine('pin', a.destination) : ''}
        </div>
        <div class="ph-col">
          ${infoLine('phone', a.contact || '—')}
          ${infoLine('mail', a.email || '—')}
          ${a.category ? infoLine('tag', APPLICANT_CATEGORY[a.category] || a.category) : ''}
        </div>
        <div class="ph-col">
          <div>${stagePill(stageOf(a, p))}</div>
          <div class="ph-line">${icon('user')}<span>Assigned to: <strong>${esc(staffName(a.assigned_staff))}</strong></span></div>
          <div class="ph-line">${icon('clipboard')}<span>Track: <strong>${esc(p.track ? p.track.name : 'None')}</strong></span></div>
          ${a.track_needs_review ? '<span class="track-hint">Default track — confirm with owner</span>' : ''}
        </div>
        <div class="ph-actions"><button type="button" class="btn btn-outline btn-sm" data-action="edit-applicant">${icon('pencil')}Edit</button></div>
      </div>
      ${pins.map(n => `<div class="pin-banner">${icon('pushpin')}<span><strong>Important:</strong> ${esc(n.body)}</span></div>`).join('')}`;
  }

  function renderProgress(a, p){
    const pct = p.total ? Math.round(p.done / p.total * 100) : 0;
    const steps = p.states.map((s, idx) => {
      const state = s.complete ? 'is-done' : (idx === p.currentIdx ? 'is-current' : 'is-todo');
      const dot = `<span class="step-dot">${s.complete ? icon('check') : (idx === p.currentIdx ? icon('clock') : `<span>${idx + 1}</span>`)}</span>`;
      if (s.items.length > 1){
        const items = s.items.map(it => `
          <button type="button" class="step-item" data-action="edit-item" data-step="${esc(s.step.key)}" data-item="${esc(it.key)}">
            <span class="si-label">${esc(it.label)}</span>${statusPill(it.status)}
            <span class="si-date">${it.status === 'done' && it.row && it.row.done_on ? esc(fmtDate(it.row.done_on)) : ''}</span>
          </button>`).join('');
        return `<li class="step is-combined ${state}">${dot}<span class="step-label">${esc(s.step.label)}</span><div class="step-items">${items}</div></li>`;
      }
      const only = s.items[0];
      const sub = s.date ? fmtDate(s.date) : (only && only.status === 'pending' ? 'Pending' : '');
      return `<li class="step ${state}"><button type="button" class="step-btn" data-action="edit-item" data-step="${esc(s.step.key)}" data-item="${esc(only ? only.key : '')}">
        ${dot}<span class="step-label">${esc(s.step.label)}</span><span class="step-date">${esc(sub)}</span></button></li>`;
    }).join('');
    $('apProgress').innerHTML = `
      <div class="card-head"><h3>${p.done}/${p.total} steps completed</h3>${p.track ? `<span class="form-note">${esc(p.track.name)}</span>` : ''}</div>
      <div class="progress progress-lg" aria-hidden="true"><span style="width:${pct}%"></span></div>
      ${p.total ? `<ol class="stepper">${steps}</ol>` : '<p class="empty-note">No processing track is set. Use Edit to choose one.</p>'}`;
  }

  function renderNotes(a){
    const notes = S.notes.filter(n => n.applicant_id === a.id)
      .sort((x, y) => (y.pinned ? 1 : 0) - (x.pinned ? 1 : 0) || String(y.created_at).localeCompare(String(x.created_at)));
    const shown = S.showAllNotes ? notes : notes.slice(0, 5);
    if (!notes.length){ $('apNotesList').innerHTML = '<p class="empty-note">No notes yet.</p>'; return; }
    $('apNotesList').innerHTML = `<ul class="note-list">${shown.map(n => {
      const mine = n.author === S.userId;
      const edited = n.updated_at && n.created_at && (new Date(n.updated_at) - new Date(n.created_at) > 60000);
      return `<li class="note${n.pinned ? ' is-pinned' : ''}">
        <span class="note-icon">${icon(n.pinned ? 'pushpin' : 'message')}</span>
        <div><p class="note-text">${esc(n.body)}</p>
          <div class="note-meta"><span class="pill cat-${esc(n.category)}">${esc(NOTE_CATEGORY[n.category] || n.category)}</span><span>${esc(staffName(n.author))} • ${esc(fmtDateTime(n.created_at))}${edited ? ' (edited)' : ''}</span></div>
        </div>
        ${mine ? `<div class="note-actions">
          <button type="button" class="text-btn" data-action="edit-note" data-id="${esc(n.id)}">${icon('pencil')}Edit</button>
          <button type="button" class="text-btn" data-action="delete-note" data-id="${esc(n.id)}">${icon('trash')}Delete</button>
        </div>` : ''}
      </li>`;
    }).join('')}</ul>
    ${notes.length > 5 ? `<div class="show-all"><button type="button" class="text-btn" data-action="toggle-notes">${S.showAllNotes ? 'Show fewer notes' : `Show all notes (${notes.length})`}</button></div>` : ''}`;
  }

  function passportState(a){
    const t = today();
    if (!a.passport_expiry) return { status: 'not_started', label: 'Not set', warn: '' };
    if (a.passport_expiry < t) return { status: 'expired', label: 'Expired', warn: `Expired on ${fmtDate(a.passport_expiry)}`, red: true };
    if (a.passport_expiry < addMonths(t, 6)) return { status: 'pending', label: 'Under 6 months', warn: `Valid for under 6 months (expires ${fmtDate(a.passport_expiry)})` };
    return { status: 'done', label: 'Valid', warn: '' };
  }
  function medicalWarning(details){
    const exp = details && details.expiry_date;
    if (!exp) return '';
    const t = today();
    if (exp < t) return `Medical expired on ${fmtDate(exp)}`;
    if (exp <= addDays(t, 14)) return `Medical expires ${fmtDate(exp)}`;
    return '';
  }
  const warnBox = (text, red) => text ? `<div class="warn${red ? ' warn-red' : ''}">${icon('alert')}<span>${esc(text)}</span></div>` : '';

  function renderRequirements(a, p){
    const ps = passportState(a);
    const cards = [`<article class="req">
      <div class="req-head"><strong>${icon('passport')}Passport</strong>${statusPill(ps.status, ps.label)}</div>
      <dl><dt>Expiry</dt><dd>${esc(fmtDate(a.passport_expiry))}</dd></dl>
      ${warnBox(ps.warn, ps.red)}
      <button type="button" class="text-btn" data-action="edit-passport">${icon('pencil')}Edit</button>
    </article>`];
    for (const s of p.states){
      for (const it of s.items){
        if (it.key === 'applied') continue;
        const form = formFor(it.key);
        const d = (it.row && it.row.details) || {};
        const rows = [[form.doneLabel, it.row && it.row.done_on ? fmtDate(it.row.done_on) : '—']];
        for (const f of form.fields){
          const v = d[f.k];
          rows.push([f.short || f.label, v ? (f.type === 'date' ? fmtDate(v) : String(v)) : '—']);
        }
        const warn = it.key === 'medical' ? medicalWarning(d) : '';
        cards.push(`<article class="req">
          <div class="req-head"><strong>${icon(form.icon)}${esc(it.label)}</strong>${statusPill(it.status)}</div>
          ${s.items.length > 1 ? `<span class="form-note">Part of ${esc(s.step.label)}</span>` : ''}
          <dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
          ${warnBox(warn, true)}
          <button type="button" class="text-btn" data-action="edit-item" data-step="${esc(s.step.key)}" data-item="${esc(it.key)}">${icon('pencil')}Edit</button>
        </article>`);
      }
    }
    $('apRequirements').innerHTML = cards.join('');
  }

  function renderPayments(a){
    const rows = S.payments.filter(p => p.applicant_id === a.id);
    $('apPayTotal').textContent = peso(S.paid.get(a.id) || 0);
    if (!rows.length){ $('apPayments').innerHTML = '<p class="empty-note">No payments recorded.</p>'; return; }
    $('apPayments').innerHTML = `<div class="table-wrap"><table class="pay-table">
      <thead><tr><th>Date</th><th>Payment type</th><th>Amount (PHP)</th><th>OR/receipt no.</th><th>Received by</th>${S.isOwner ? '<th><span class="visually-hidden">Actions</span></th>' : ''}</tr></thead>
      <tbody>${rows.map(p => `
        <tr class="${p.voided ? 'is-voided' : ''}">
          <td class="cell-date nowrap">${esc(fmtDate(p.paid_on))}</td>
          <td class="cell-main"><div><strong>${esc(p.payment_type)}</strong>${p.notes ? `<span class="sub-text pay-notes">${esc(p.notes)}</span>` : ''}${p.voided ? `<span class="void-note">Voided by ${esc(staffName(p.voided_by))} on ${esc(fmtDate(dayOf(p.voided_at)))}: ${esc(p.void_reason)}</span>` : ''}</div></td>
          <td class="cell-status amt"><span class="amt-value">${esc(peso(toCents(p.amount)))}</span>${p.voided ? ' <span class="pill status-pill status-expired">Voided</span>' : ''}</td>
          <td class="cell-row cell-first">${cellLabel('file', 'OR/receipt no.')}<span>${esc(p.or_number || '—')}</span></td>
          <td class="cell-row">${cellLabel('user', 'Received by')}<span>${esc(staffName(p.received_by))}</span></td>
          ${S.isOwner ? (p.voided ? '<td></td>' : `<td class="cell-buttons"><button type="button" class="text-btn" data-action="void-payment" data-id="${esc(p.id)}">Void</button></td>`) : ''}
        </tr>`).join('')}</tbody></table></div>`;
  }

  function renderDeployment(a, p){
    const t = today();
    let countdown;
    if (a.status === 'withdrawn') countdown = '<div class="countdown is-none">Withdrawn</div>';
    else if (p.deployed) countdown = `<div class="countdown">${icon('plane')}<span>Deployed${p.deployedOn ? ' on ' + esc(fmtDate(p.deployedOn)) : ''}</span></div>`;
    else if (a.flight_date){
      const n = daysBetween(t, a.flight_date);
      if (n > 1) countdown = `<div class="countdown">${icon('calendar')}<span>Deploys in ${n} days</span></div>`;
      else if (n === 1) countdown = `<div class="countdown">${icon('calendar')}<span>Deploys tomorrow</span></div>`;
      else if (n === 0) countdown = `<div class="countdown">${icon('calendar')}<span>Deploys today</span></div>`;
      else countdown = `<div class="countdown is-late">${icon('alert')}<span>Flight date passed ${-n} day${-n === 1 ? '' : 's'} ago. Mark Flight as done when confirmed.</span></div>`;
    } else countdown = '<div class="countdown is-none">No flight date set yet</div>';
    $('apDeployment').innerHTML = `
      <div class="card-head"><h3>Deployment</h3></div>
      <dl class="info-list">
        <dt>${icon('building')}Employer</dt><dd>${esc(a.employer || '—')}</dd>
        <dt>${icon('pin')}Country</dt><dd>${esc(a.destination || '—')}</dd>
        <dt>${icon('plane')}Flight date</dt><dd>${esc(fmtDate(a.flight_date))}</dd>
        <dt>${icon('calendar')}Deployment date</dt><dd>${esc(fmtDate(p.deployedOn))}</dd>
      </dl>
      ${countdown}`;
  }

  function activityText(row){
    const d = row.details || {};
    switch (row.action){
      case 'created': return `created this profile${d.from_application ? ' from a website application' : ''}.`;
      case 'profile_updated': return `updated ${esc((d.fields || []).join(', ') || 'the profile')}.`;
      case 'assigned': return d.to ? `assigned this applicant to <strong>${esc(staffName(d.to))}</strong>.` : 'removed the staff assignment.';
      case 'track_changed': return `changed the track to <strong>${esc(d.to || '—')}</strong>.`;
      case 'status_changed': return `changed the status to <strong>${esc(d.to || '—')}</strong>.`;
      case 'step_item_updated': return `updated <strong>${esc(d.item || '')}</strong>${d.from !== d.to ? `: ${esc(STATUS_LABEL[d.from] || d.from || '—')} → ${esc(STATUS_LABEL[d.to] || d.to || '—')}` : ''}.`;
      case 'passport_updated': return `set the passport expiry to <strong>${esc(fmtDate(d.to))}</strong>.`;
      case 'payment_added': return `recorded a payment of <strong>${esc(peso(toCents(d.amount)))}</strong> (${esc(d.type || '')}).`;
      case 'payment_voided': return `voided a payment of <strong>${esc(peso(toCents(d.amount)))}</strong> (${esc(d.type || '')}). Reason: ${esc(d.reason || '')}`;
      case 'note_added': return `added a ${d.pinned ? 'pinned ' : ''}note: “${esc(truncate(d.body, 80))}”`;
      case 'note_edited': return `edited a note: “${esc(truncate(d.body, 80))}”`;
      case 'note_deleted': return `deleted a note: “${esc(truncate(d.body, 80))}”`;
      case 'document_uploaded': return `uploaded <strong>${esc(d.name || 'a document')}</strong>.`;
      case 'document_replaced': return `replaced <strong>${esc(d.name || 'a document')}</strong>.`;
      default: return esc(row.action);
    }
  }
  const activityItem = (row, extra) => `<li><strong>${esc(staffName(row.actor))}</strong> ${activityText(row)}${extra || ''}<span class="tl-meta">${esc(fmtDateTime(row.created_at))}</span></li>`;

  function renderActivity(){
    if (!S.profileId) return;
    $('apActivity').innerHTML = S.profileActivity.length
      ? `<ol class="timeline">${S.profileActivity.map(r => activityItem(r)).join('')}</ol>`
      : '<p class="empty-note">No activity yet.</p>';
  }

  // Uploaded file names look like 1734700000000-medical--result.pdf
  function docLabel(fileName){
    const m = /^\d+-([a-z]+)--(.+)$/.exec(fileName);
    if (m) return { type: DOC_TYPES[m[1]] || 'Document', name: m[2] };
    return { type: 'Document', name: fileName.replace(/^\d+-/, '') };
  }
  function renderDocuments(){
    if (!S.profileId) return;
    const a = applicantById(S.profileId);
    if (!a) return;
    const app = a.application_id ? appsCache.find(x => x.id === a.application_id) : null;
    const docs = [];
    if (app && app.cv_path) docs.push({ bucket: 'cvs', path: app.cv_path, title: 'CV', meta: `From website application • ${fmtDate(dayOf(app.created_at))}`, download: 'cv' });
    if (app && app.passport_path) docs.push({ bucket: 'passports', path: app.passport_path, title: 'Passport copy', meta: `From website application • ${fmtDate(dayOf(app.created_at))}`, download: 'passport' });
    for (const f of S.profileDocs){
      const label = docLabel(f.name);
      const size = f.metadata && f.metadata.size;
      docs.push({ bucket: BUCKET, path: `${a.id}/${f.name}`, title: label.type, sub: label.name, meta: `${size ? fileSize(size) + ' • ' : ''}Uploaded ${fmtDate(dayOf(f.updated_at || f.created_at))}`, download: label.name, replace: true });
    }
    $('apDocuments').innerHTML = docs.length ? `<ul class="doc-list">${docs.map(d => `
      <li class="doc">${icon('file')}
        <div><div class="doc-name">${esc(d.title)}</div>${d.sub ? `<span class="sub-text">${esc(d.sub)}</span>` : ''}<span class="sub-text">${esc(d.meta)}</span></div>
        <div class="doc-actions">
          <button type="button" class="icon-btn" data-action="doc-view" data-bucket="${esc(d.bucket)}" data-path="${esc(d.path)}" aria-label="View ${esc(d.title)}" title="View">${icon('eye')}</button>
          <button type="button" class="icon-btn" data-action="doc-download" data-bucket="${esc(d.bucket)}" data-path="${esc(d.path)}" data-name="${esc(d.download)}" aria-label="Download ${esc(d.title)}" title="Download">${icon('download')}</button>
          ${d.replace ? `<button type="button" class="icon-btn" data-action="doc-replace" data-path="${esc(d.path)}" data-name="${esc(d.sub || d.title)}" aria-label="Replace ${esc(d.title)}" title="Replace">${icon('upload')}</button>` : ''}
        </div>
      </li>`).join('')}</ul>` : '<p class="empty-note">No documents yet.</p>';
  }

  // ---- Overview (owner only) ----
  function renderOverview(){
    if (!S.isOwner || !S.ready) return;
    const t = today();
    const month = t.slice(0, 7);
    const in30 = addDays(t, 30);
    const live = S.applicants.filter(a => a.status !== 'withdrawn');
    const inProcess = live.filter(a => !S.prog.get(a.id).deployed);

    const deployedThisMonth = live.filter(a => { const p = S.prog.get(a.id); return p.deployed && p.deployedOn && p.deployedOn.startsWith(month); }).length;
    const upcoming = inProcess.filter(a => a.flight_date && a.flight_date >= t && a.flight_date <= in30).sort((x, y) => x.flight_date.localeCompare(y.flight_date));
    const paidMonth = S.payments.filter(p => !p.voided && String(p.paid_on).startsWith(month)).reduce((sum, p) => sum + toCents(p.amount), 0);
    const kpi = (ic, label, value) => `<div class="stat"><div class="stat-icon">${icon(ic)}</div><div><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div></div></div>`;
    $('ovKpis').innerHTML = kpi('users', 'Total active applicants', inProcess.length)
      + kpi('plane', 'Deployed this month', deployedThisMonth)
      + kpi('calendar', 'For deployment (next 30 days)', upcoming.length)
      + kpi('coins', 'Payments collected this month (PHP)', peso(paidMonth));

    // Pipeline per track
    const tracks = activeTracks();
    if (!tracks.some(tr => tr.id === S.ovTrack)) S.ovTrack = tracks[0] ? tracks[0].id : null;
    $('ovTrackPicker').innerHTML = tracks.map(tr => `<button type="button" class="at-pill-btn" data-ov-track="${esc(tr.id)}" aria-pressed="${tr.id === S.ovTrack}">${esc(tr.name)}</button>`).join('');
    const track = trackById(S.ovTrack);
    if (track){
      const counts = stepsOf(track).map(step => [step.label, inProcess.filter(a => {
        const p = S.prog.get(a.id);
        return a.track_id === track.id && p.current && p.current.step.key === step.key;
      }).length]);
      const max = Math.max(1, ...counts.map(c => c[1]));
      $('ovPipeline').innerHTML = counts.map(([label, n]) => `<div class="pipe-row"><span>${esc(label)}</span><span class="pipe-bar" aria-hidden="true"><span style="width:${Math.round(n / max * 100)}%"></span></span><span class="pipe-count">${n}</span></div>`).join('');
    } else $('ovPipeline').innerHTML = '<p class="empty-note">No active tracks.</p>';

    $('ovUpcoming').innerHTML = upcoming.length ? `<ul class="list-rows">${upcoming.map(a => {
      const n = daysBetween(t, a.flight_date);
      return `<li class="list-row"><span class="initials" aria-hidden="true">${esc(initials(a.full_name))}</span>
        <div class="grow"><button type="button" class="link-btn" data-open="${esc(a.id)}">${esc(a.full_name)}</button><span class="sub-line">${icon('pin')}<span>${esc(a.destination || '—')}</span></span></div>
        <span class="date-chip">${icon('calendar')}${esc(fmtDate(a.flight_date, { year: undefined }))}<span class="visually-hidden">, ${n === 0 ? 'today' : `in ${n} days`}</span></span></li>`;
    }).join('')}</ul>` : '<p class="empty-note">No flights in the next 30 days.</p>';

    // Alerts
    const alerts = getAlerts(inProcess, t);
    S.alerts = alerts;
    $('ovAlerts').innerHTML = alerts.map((al, i) => `<button type="button" class="alert-row" data-alert="${i}">${icon('alert')}<span class="grow">${esc(al.title)}</span><span class="count-badge${al.rows.length ? '' : ' is-zero'}">${al.rows.length}</span></button>`).join('');

    // Pinned notes
    const pinned = S.notes.filter(n => n.pinned).map(n => [n, applicantById(n.applicant_id)]).filter(([, a]) => a && a.status !== 'withdrawn');
    $('ovPinned').innerHTML = pinned.length ? `<ul class="list-rows">${pinned.map(([n, a]) => `<li class="list-row">${icon('pushpin')}<div class="grow"><button type="button" class="link-btn" data-open="${esc(a.id)}">${esc(a.full_name)}</button> — <span class="note-inline">${esc(n.body)}</span><span class="tl-meta">${esc(staffName(n.author))} • ${esc(fmtDate(dayOf(n.created_at)))}</span></div></li>`).join('')}</ul>` : '<p class="empty-note">No pinned notes.</p>';

    // Recent activity
    const recent = S.activity.slice(0, 12);
    $('ovActivity').innerHTML = recent.length ? `<ol class="timeline">${recent.map(r => {
      const a = applicantById(r.applicant_id);
      return activityItem(r, a ? ` <span class="sub-text">Applicant: <button type="button" class="link-btn" data-open="${esc(a.id)}">${esc(a.full_name)}</button></span>` : '');
    }).join('')}</ol>` : '<p class="empty-note">No activity yet.</p>';

    renderChart(live, month);
  }

  function getAlerts(inProcess, t){
    const medical = [], passport = [], stuck = [];
    for (const a of inProcess){
      const p = S.prog.get(a.id);
      const med = S.itemByKey.get(a.id + '|medical');
      const exp = med && med.details && med.details.expiry_date;
      if (exp && exp <= addDays(t, 14)) medical.push([a, exp < t ? `Medical expired ${fmtDate(exp)}` : `Medical expires ${fmtDate(exp)}`]);
      if (a.passport_expiry && a.passport_expiry < addMonths(t, 6)) passport.push([a, a.passport_expiry < t ? `Passport expired ${fmtDate(a.passport_expiry)}` : `Passport expires ${fmtDate(a.passport_expiry)}`]);
      if (a.status === 'active' && p.current && daysBetween(p.since, t) > 30) stuck.push([a, `On ${p.current.step.label} for ${daysBetween(p.since, t)} days`]);
    }
    return [
      { title: 'Medical expiring within 14 days', rows: medical },
      { title: 'Passport valid for under 6 months', rows: passport },
      { title: 'Stuck on the same step for over 30 days', rows: stuck }
    ];
  }

  function renderChart(live, month){
    const months = [];
    for (let i = 5; i >= 0; i--) months.push(addMonths(month + '-01', -i).slice(0, 7));
    const counts = months.map(m => live.filter(a => { const p = S.prog.get(a.id); return p.deployed && p.deployedOn && p.deployedOn.startsWith(m); }).length);
    const W = 640, H = 260, L = 40, R = 12, T = 26, B = 34;
    const top = Math.max(4, Math.ceil(Math.max(...counts) / 2) * 2);
    const stepVal = top <= 6 ? 1 : Math.ceil(top / 5);
    const y = v => T + (H - T - B) * (1 - v / top);
    const slot = (W - L - R) / months.length;
    const bw = Math.min(64, slot * 0.6);
    let grid = '';
    for (let v = 0; v <= top; v += stepVal){
      grid += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#E3E0DA" stroke-width="1"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" font-size="12" fill="#5C5851">${v}</text>`;
    }
    const bars = months.map((m, i) => {
      const x = L + slot * i + (slot - bw) / 2;
      const label = utc(m + '-01').toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
      return `<rect x="${x}" y="${y(counts[i])}" width="${bw}" height="${Math.max(0, y(0) - y(counts[i]))}" rx="4" fill="#F15A24"/>`
        + `<text x="${x + bw / 2}" y="${y(counts[i]) - 7}" text-anchor="middle" font-size="13" font-weight="700" fill="#242426">${counts[i]}</text>`
        + `<text x="${x + bw / 2}" y="${H - 10}" text-anchor="middle" font-size="13" fill="#5C5851">${esc(label)}</text>`;
    }).join('');
    const summary = months.map((m, i) => `${utc(m + '-01').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })}: ${counts[i]}`).join(', ');
    $('ovChart').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc('Deployments per month. ' + summary)}">${grid}${bars}</svg>`;
  }

  function openAlertList(index){
    const al = (S.alerts || [])[index];
    if (!al) return;
    $('apListTitle').textContent = al.title;
    $('apListBody').innerHTML = al.rows.length ? al.rows.map(([a, detail]) => `
      <div class="pick-row"><span class="initials" aria-hidden="true">${esc(initials(a.full_name))}</span>
        <div class="grow"><button type="button" class="link-btn" data-open="${esc(a.id)}">${esc(a.full_name)}</button><span class="sub-text">${esc(detail)}</span></div></div>`).join('')
      : '<p class="empty-note">Nothing to show.</p>';
    showModal('apListModal');
  }

  // ---- Settings (owner only) ----
  const clone = v => JSON.parse(JSON.stringify(v));
  function draftFromTrack(t){
    return { id: t.id, code: t.code, name: t.name, active: t.active, isNew: false, dirty: false,
      categories: (t.applies_to && t.applies_to.categories) || [], destinations: ((t.applies_to && t.applies_to.destinations) || []).join(', '),
      steps: clone(stepsOf(t)) };
  }
  function allDrafts(){
    const list = S.tracks.map(t => {
      const d = S.drafts[t.id];
      if (!d || !d.dirty) S.drafts[t.id] = draftFromTrack(t);
      return S.drafts[t.id];
    });
    if (S.newTrack) list.push(S.newTrack);
    return list;
  }
  const draftById = id => id === 'new' ? S.newTrack : S.drafts[id];

  function renderSettings(){
    if (!S.isOwner || !S.ready) return;
    $('stTracks').innerHTML = allDrafts().map(d => {
      const id = d.isNew ? 'new' : d.id;
      const steps = d.steps.map((s, i) => `
        <li class="track-step">
          <div class="ts-row">
            <span class="ts-num">${i + 1}</span>
            <input type="text" class="at-input" data-ts-field="step" data-step="${i}" value="${esc(s.label)}" aria-label="Step ${i + 1} label" maxlength="60" required>
            <span class="key-tag">${esc(s.key || 'new')}</span>
            <button type="button" class="icon-btn" data-ts="up" data-step="${i}" aria-label="Move step ${i + 1} up" ${i === 0 ? 'disabled' : ''}>${icon('arrow-up')}</button>
            <button type="button" class="icon-btn" data-ts="down" data-step="${i}" aria-label="Move step ${i + 1} down" ${i === d.steps.length - 1 ? 'disabled' : ''}>${icon('arrow-down')}</button>
            <button type="button" class="icon-btn" data-ts="remove-step" data-step="${i}" aria-label="Remove step ${i + 1}" ${d.steps.length <= 1 ? 'disabled' : ''}>${icon('trash')}</button>
          </div>
          <div class="ts-items">
            ${s.items.map((it, j) => `<div class="ts-row">
              <input type="text" class="at-input" data-ts-field="item" data-step="${i}" data-item="${j}" value="${esc(it.label)}" aria-label="Step ${i + 1} item ${j + 1} label" maxlength="60" required>
              <span class="key-tag">${esc(it.key || 'new')}</span>
              <button type="button" class="icon-btn" data-ts="remove-item" data-step="${i}" data-item="${j}" aria-label="Remove item ${j + 1} of step ${i + 1}" ${s.items.length <= 1 ? 'disabled' : ''}>${icon('trash')}</button>
            </div>`).join('')}
            <button type="button" class="text-btn" data-ts="add-item" data-step="${i}">${icon('plus')}Add item done in the same step</button>
          </div>
        </li>`).join('');
      return `<form class="track-card" data-track="${esc(id)}">
        <div class="track-grid">
          <div class="field"><label for="tsName-${esc(id)}">Track name</label><input type="text" id="tsName-${esc(id)}" data-ts-field="name" value="${esc(d.name)}" required maxlength="120"></div>
          <div class="field"><label for="tsCode-${esc(id)}">Code</label><input type="text" id="tsCode-${esc(id)}" data-ts-field="code" value="${esc(d.code)}" required maxlength="10" ${d.isNew ? '' : 'readonly'}></div>
          <label class="switch"><input type="checkbox" data-ts-field="active" ${d.active ? 'checked' : ''}>Active</label>
        </div>
        <fieldset class="track-applies">
          <legend>Used automatically for</legend>
          <div class="check-row">
            ${Object.entries(APPLICANT_CATEGORY).map(([v, l]) => `<label><input type="checkbox" data-ts-field="category" value="${esc(v)}" ${d.categories.includes(v) ? 'checked' : ''}>${esc(l)}</label>`).join('')}
          </div>
          <div class="field"><label for="tsDest-${esc(id)}">Destinations (comma separated)</label><input type="text" id="tsDest-${esc(id)}" data-ts-field="destinations" value="${esc(d.destinations)}" maxlength="500"></div>
        </fieldset>
        <strong>Steps</strong>
        <ol class="track-steps">${steps}</ol>
        <button type="button" class="btn btn-outline btn-sm" data-ts="add-step">${icon('plus')}Add step</button>
        <div class="ts-foot">
          <span class="form-note">${d.dirty ? 'Unsaved changes' : ''}</span>
          ${d.isNew || d.dirty ? `<button type="button" class="btn btn-outline btn-sm" data-ts="reset">${d.isNew ? 'Cancel' : 'Undo changes'}</button>` : ''}
          <button type="submit" class="btn btn-primary btn-sm">Save track</button>
        </div>
      </form>`;
    }).join('');

    const types = [...S.paymentTypes];
    $('stPaymentTypes').innerHTML = types.length ? types.map((pt, i) => `
      <form class="pt-row" data-pt="${esc(pt.id)}">
        <label for="pt-${esc(pt.id)}" class="visually-hidden">Payment type name</label>
        <input type="text" id="pt-${esc(pt.id)}" class="at-input" value="${esc(pt.name)}" required maxlength="80">
        <label class="switch"><input type="checkbox" data-pt-active ${pt.active ? 'checked' : ''}>Active</label>
        <button type="button" class="icon-btn" data-pt-move="-1" aria-label="Move ${esc(pt.name)} up" ${i === 0 ? 'disabled' : ''}>${icon('arrow-up')}</button>
        <button type="button" class="icon-btn" data-pt-move="1" aria-label="Move ${esc(pt.name)} down" ${i === types.length - 1 ? 'disabled' : ''}>${icon('arrow-down')}</button>
        <button type="submit" class="btn btn-outline btn-sm">Save</button>
      </form>`).join('') : '<p class="empty-note">No payment types yet.</p>';
  }

  function uniqueKey(base, used){
    let key = base, n = 2;
    while (used.has(key)) key = `${base}_${n++}`;
    used.add(key);
    return key;
  }

  async function saveTrack(id){
    const d = draftById(id);
    if (!d) return;
    const name = clean(d.name);
    const code = clean(d.code);
    if (!name || !code){ alert('Track name and code are required.'); return; }
    if (!d.steps.length){ alert('A track needs at least one step.'); return; }
    for (const s of d.steps){
      if (!clean(s.label) || !s.items.length || s.items.some(it => !clean(it.label))){ alert('Every step and item needs a label.'); return; }
    }
    const stepKeys = new Set(d.steps.filter(s => s.key).map(s => s.key));
    const itemKeys = new Set(d.steps.flatMap(s => s.items.filter(it => it.key).map(it => it.key)));
    const steps = d.steps.map(s => ({
      key: s.key || uniqueKey(slugify(s.label), stepKeys),
      label: clean(s.label),
      items: s.items.map(it => ({ key: it.key || uniqueKey(slugify(it.label), itemKeys), label: clean(it.label) }))
    }));
    const destinations = d.destinations.split(',').map(x => x.trim()).filter(Boolean);
    const payload = { name, active: !!d.active, applies_to: { categories: d.categories, destinations }, steps };
    let error;
    if (d.isNew){
      payload.code = code;
      payload.sort_order = Math.max(0, ...S.tracks.map(t => t.sort_order || 0)) + 1;
      ({ error } = await sb.from('processing_tracks').insert(payload));
    } else {
      ({ error } = await sb.from('processing_tracks').update(payload).eq('id', d.id));
    }
    if (error){ alert('Could not save track. ' + error.message); return; }
    if (d.isNew) S.newTrack = null; else delete S.drafts[d.id];
    await LOADERS.processing_tracks();
    refreshAll();
  }

  // ---- Applicant modal (new / edit) ----
  function trackOptions(){
    return '<option value="auto">Automatic (from category and destination)</option>'
      + S.tracks.filter(t => t.active || (S.editCtx && S.editCtx.applicant && S.editCtx.applicant.track_id === t.id))
        .map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
  }
  function updateTrackHint(){
    const hint = $('apfTrackHint');
    if ($('apfTrack').value !== 'auto'){ hint.textContent = ''; return; }
    const r = autoTrack($('apfCategory').value, $('apfDestination').value);
    hint.textContent = !r.track ? 'No active track available.' : r.review
      ? `Default track — confirm with owner (uses ${r.track.name}).`
      : `Uses ${r.track.name}.`;
  }

  function openApplicantModal(applicant, prefill){
    const f = $('apEditForm');
    f.reset();
    S.editCtx = { applicant: applicant || null, prefill: prefill || null };
    $('apEditTitle').textContent = applicant ? 'Edit applicant' : 'New applicant';
    $('apEditIntro').hidden = !(prefill && prefill.application_id);
    $('apEditIntro').textContent = prefill && prefill.application_id ? 'Filled in from the website application. Its CV and passport copy are linked, not copied.' : '';
    $('apfJob').innerHTML = '<option value="">— None —</option>' + jobsCache.map(j => `<option value="${esc(j.id)}">${esc(j.title)} — ${esc(j.destination || '')}${j.status !== 'active' ? ' (closed)' : ''}</option>`).join('');
    $('apfStaff').innerHTML = '<option value="">— Unassigned —</option>' + Object.entries(staffProfiles).sort((x, y) => String(x[1]).localeCompare(String(y[1]))).map(([id, n]) => `<option value="${esc(id)}">${esc(n)}</option>`).join('');
    $('apfTrack').innerHTML = trackOptions();
    const v = applicant || prefill || {};
    $('apfName').value = v.full_name || '';
    $('apfContact').value = v.contact || '';
    $('apfEmail').value = v.email || '';
    $('apfJob').value = v.job_id && jobsCache.some(j => j.id === v.job_id) ? v.job_id : '';
    $('apfPosition').value = v.position || '';
    $('apfEmployer').value = v.employer || '';
    $('apfCategory').value = v.category || '';
    $('apfDestination').value = v.destination || '';
    $('apfStaff').value = applicant ? (applicant.assigned_staff || '') : (S.userId && staffProfiles[S.userId] ? S.userId : '');
    if (applicant && applicant.assigned_staff && !staffProfiles[applicant.assigned_staff]){
      $('apfStaff').insertAdjacentHTML('beforeend', `<option value="${esc(applicant.assigned_staff)}">${esc(nameOf(applicant.assigned_staff))}</option>`);
      $('apfStaff').value = applicant.assigned_staff;
    }
    $('apfTrack').value = applicant && applicant.track_id && !applicant.track_needs_review ? applicant.track_id : 'auto';
    if (!$('apfTrack').value) $('apfTrack').value = 'auto';
    $('apfPassport').value = (applicant && applicant.passport_expiry) || '';
    $('apfFlight').value = (applicant && applicant.flight_date) || '';
    $('apfStatusField').hidden = !(S.isOwner && applicant);
    $('apfStatus').value = applicant && applicant.status === 'withdrawn' ? 'withdrawn' : 'active';
    updateTrackHint();
    showModal('apEditModal');
  }

  function fillFromJob(jobId){
    const job = jobsCache.find(j => j.id === jobId);
    if (!job) return;
    $('apfPosition').value = job.title || '';
    $('apfEmployer').value = job.employer || '';
    $('apfDestination').value = job.destination || '';
    if (job.category) $('apfCategory').value = job.category;
    updateTrackHint();
  }

  const FIELD_LABELS = { full_name: 'name', contact: 'contact number', email: 'email', job_id: 'job posting', position: 'position', employer: 'employer', destination: 'destination', category: 'category', passport_expiry: 'passport expiry', flight_date: 'flight date' };

  async function saveApplicant(){
    const ctx = S.editCtx || {};
    const a = ctx.applicant;
    let trackId, review;
    if ($('apfTrack').value === 'auto'){
      const r = autoTrack($('apfCategory').value, $('apfDestination').value);
      trackId = r.track ? r.track.id : null;
      review = r.review;
    } else {
      trackId = $('apfTrack').value;
      review = false;
    }
    const payload = {
      full_name: clean($('apfName').value),
      contact: clean($('apfContact').value),
      email: clean($('apfEmail').value),
      job_id: $('apfJob').value || null,
      position: clean($('apfPosition').value),
      employer: clean($('apfEmployer').value),
      destination: clean($('apfDestination').value),
      category: $('apfCategory').value || null,
      track_id: trackId,
      track_needs_review: review,
      assigned_staff: $('apfStaff').value || null,
      passport_expiry: $('apfPassport').value || null,
      flight_date: $('apfFlight').value || null
    };
    if (!payload.full_name){ alert('Full name is required.'); return; }

    if (!a){
      if (ctx.prefill && ctx.prefill.application_id) payload.application_id = ctx.prefill.application_id;
      const { data, error } = await sb.from('applicants').insert(payload).select().single();
      if (error){
        alert(error.code === '23505' ? 'A profile already exists for this application.' : 'Could not create the applicant. ' + error.message);
        return;
      }
      // The "Applied" item is done from the start.
      const track = trackById(data.track_id);
      const appliedStep = stepsOf(track).find(s => (s.items || []).some(it => it.key === 'applied'));
      if (appliedStep){
        await sb.from('applicant_step_items').upsert({
          applicant_id: data.id, step_key: appliedStep.key, item_key: 'applied', status: 'done',
          done_on: (ctx.prefill && ctx.prefill.applied_on) || today(), details: {}
        }, { onConflict: 'applicant_id,step_key,item_key' });
      }
      await logActivity(data.id, 'created', { from_application: !!payload.application_id, track: track ? track.name : null });
      if (payload.assigned_staff) await logActivity(data.id, 'assigned', { to: payload.assigned_staff });
      hideModal('apEditModal');
      await reload(['applicants', 'applicant_step_items', 'applicant_activity']);
      decorateAppRows();
      openProfile(data.id);
      return;
    }

    if (S.isOwner){
      const want = $('apfStatus').value;
      if (want === 'withdrawn' && a.status !== 'withdrawn') payload.status = 'withdrawn';
      if (want === 'active' && a.status === 'withdrawn') payload.status = S.prog.get(a.id).deployed ? 'deployed' : 'active';
    }
    const { error } = await sb.from('applicants').update(payload).eq('id', a.id);
    if (error){ alert('Could not save the applicant. ' + error.message); return; }

    const changed = Object.keys(FIELD_LABELS).filter(k => (a[k] ?? null) !== (payload[k] ?? null)).map(k => FIELD_LABELS[k]);
    if (changed.length) await logActivity(a.id, 'profile_updated', { fields: changed });
    if ((a.assigned_staff || null) !== payload.assigned_staff) await logActivity(a.id, 'assigned', { to: payload.assigned_staff });
    if ((a.track_id || null) !== payload.track_id){ const t = trackById(payload.track_id); await logActivity(a.id, 'track_changed', { to: t ? t.name : null }); }
    if (payload.status) await logActivity(a.id, 'status_changed', { to: payload.status });
    hideModal('apEditModal');
    await reload(['applicants', 'applicant_activity']);
  }

  // ---- Create from website application ----
  function renderPicker(){
    const linked = new Map(S.applicants.filter(a => a.application_id).map(a => [a.application_id, a.id]));
    const list = appsCache.filter(app => matchesSearch('apPickSearch', [app.full_name, app.contact_number, app.email, app.job_title_snapshot]));
    $('apPickList').innerHTML = list.length ? list.map(app => {
      const existing = linked.get(app.id);
      return `<div class="pick-row"><span class="initials" aria-hidden="true">${esc(initials(app.full_name))}</span>
        <div class="grow"><strong>${esc(app.full_name)}</strong>
          <span class="sub-text">${esc(app.job_title_snapshot || '—')} • ${esc(app.contact_number || '')}</span>
          <span class="sub-text">Applied ${esc(fmtDate(dayOf(app.created_at)))}</span></div>
        ${existing
          ? `<button type="button" class="btn btn-outline btn-sm" data-open="${esc(existing)}">Open profile</button>`
          : `<button type="button" class="btn btn-primary btn-sm" data-create-from="${esc(app.id)}">Create profile</button>`}
      </div>`;
    }).join('') : '<p class="empty-note">No applications found.</p>';
  }

  function createFromApplication(appId){
    const existing = S.applicants.find(a => a.application_id === appId);
    if (existing){ openProfile(existing.id); return; }
    const app = appsCache.find(x => x.id === appId);
    if (!app) return;
    const job = jobsCache.find(j => j.id === app.job_id);
    hideModal('apPickModal');
    openApplicantModal(null, {
      application_id: app.id, applied_on: dayOf(app.created_at),
      full_name: app.full_name, contact: app.contact_number, email: app.email,
      job_id: job ? job.id : null, position: job ? job.title : (app.job_title_snapshot !== 'Other / not listed' ? app.job_title_snapshot : ''),
      employer: job ? job.employer : '', destination: job ? job.destination : '', category: job ? job.category : ''
    });
  }

  // Adds "Create profile" / "Open profile" to each row of the existing Applications tab.
  function decorateAppRows(){
    if (!S.ready) return;
    const linked = new Map(S.applicants.filter(a => a.application_id).map(a => [a.application_id, a.id]));
    document.querySelectorAll('#appsTableBody tr').forEach(tr => {
      const sel = tr.querySelector('.status-select');
      const stack = tr.querySelector('td:last-child .btn-stack');
      if (!sel || !stack) return;
      let btn = stack.querySelector('.at-profile-btn');
      if (!btn){
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-outline btn-sm at-profile-btn';
        stack.prepend(btn);
      }
      btn.dataset.appId = sel.dataset.id;
      btn.innerHTML = linked.has(sel.dataset.id) ? `${icon('user')}Open profile` : `${icon('plus')}Create profile`;
    });
  }

  // ---- Step item modal ----
  function openItemModal(stepKey, itemKey){
    const a = applicantById(S.profileId);
    if (!a || !itemKey) return;
    const p = S.prog.get(a.id);
    const st = p.states.find(s => s.step.key === stepKey);
    const it = st && st.items.find(i => i.key === itemKey);
    if (!it) return;
    const form = formFor(itemKey);
    const row = it.row;
    S.itemCtx = { mode: 'item', applicantId: a.id, stepKey, itemKey, label: it.label, stepLabel: st.step.label, row, form };
    $('apItemTitle').textContent = it.label + (st.items.length > 1 ? ` (${st.step.label})` : '');
    $('apItemStatusField').hidden = false;
    $('apItemDoneField').hidden = false;
    $('apItemStatus').value = row ? row.status : 'not_started';
    $('apItemDoneLabel').textContent = form.doneLabel;
    $('apItemDone').value = (row && row.done_on) || '';
    const d = (row && row.details) || {};
    $('apItemFields').innerHTML = form.fields.map(f => {
      const id = 'apItemF-' + f.k;
      if (f.type === 'textarea') return `<div class="field"><label for="${id}">${esc(f.label)}</label><textarea id="${id}" rows="3" maxlength="2000" placeholder="${esc(f.placeholder || '')}"></textarea></div>`;
      if (f.type === 'select') return `<div class="field"><label for="${id}">${esc(f.label)}</label><select id="${id}"><option value="">—</option>${f.options.map(o => `<option value="${esc(o)}">${esc(o)}</option>`).join('')}</select></div>`;
      return `<div class="field"><label for="${id}">${esc(f.label)}</label><input type="${f.type === 'date' ? 'date' : 'text'}" id="${id}" maxlength="200"></div>`;
    }).join('');
    for (const f of form.fields){
      const value = itemKey === 'ticket' && f.k === 'flight_date' ? (d.flight_date || a.flight_date || '') : (d[f.k] || '');
      $('apItemF-' + f.k).value = value;
    }
    showModal('apItemModal');
  }

  function openPassportModal(){
    const a = applicantById(S.profileId);
    if (!a) return;
    S.itemCtx = { mode: 'passport', applicantId: a.id };
    $('apItemTitle').textContent = 'Passport';
    $('apItemStatusField').hidden = true;
    $('apItemDoneField').hidden = true;
    $('apItemFields').innerHTML = '<div class="field"><label for="apItemF-passport">Passport expiry date</label><input type="date" id="apItemF-passport"></div>';
    $('apItemF-passport').value = a.passport_expiry || '';
    showModal('apItemModal');
  }

  async function saveItem(){
    const c = S.itemCtx;
    if (!c) return;
    if (c.mode === 'passport'){
      const value = $('apItemF-passport').value || null;
      const { error } = await sb.from('applicants').update({ passport_expiry: value }).eq('id', c.applicantId);
      if (error){ alert('Could not save. ' + error.message); return; }
      await logActivity(c.applicantId, 'passport_updated', { to: value });
      hideModal('apItemModal');
      await reload(['applicants', 'applicant_activity']);
      return;
    }
    const status = $('apItemStatus').value;
    let doneOn = $('apItemDone').value || null;
    if (status === 'done' && !doneOn) doneOn = today();
    const details = Object.assign({}, (c.row && c.row.details) || {});
    for (const f of c.form.fields){
      const v = clean($('apItemF-' + f.k).value);
      if (v === null) delete details[f.k]; else details[f.k] = v;
    }
    const { error } = await sb.from('applicant_step_items').upsert({
      applicant_id: c.applicantId, step_key: c.stepKey, item_key: c.itemKey, status, done_on: doneOn, details
    }, { onConflict: 'applicant_id,step_key,item_key' });
    if (error){ alert('Could not save. ' + error.message); return; }
    // The ticket's flight date is the applicant's flight date.
    const tables = ['applicant_step_items', 'applicant_activity', 'applicants'];
    if (c.itemKey === 'ticket' && details.flight_date){
      const a = applicantById(c.applicantId);
      if (a && a.flight_date !== details.flight_date){
        await sb.from('applicants').update({ flight_date: details.flight_date }).eq('id', c.applicantId);
      }
    }
    await logActivity(c.applicantId, 'step_item_updated', { step: c.stepLabel, item: c.label, from: c.row ? c.row.status : 'not_started', to: status });
    hideModal('apItemModal');
    await reload(tables);
  }

  // ---- Payments ----
  function openPaymentModal(){
    if (!S.profileId) return;
    $('apPayForm').reset();
    $('apPayDate').value = today();
    $('apPayType').innerHTML = '<option value="">Select payment type</option>' + S.paymentTypes.filter(t => t.active).map(t => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join('');
    $('apPayReceived').value = staffProfiles[S.userId] || 'You';
    showModal('apPayModal');
  }
  async function savePayment(){
    const amount = Number($('apPayAmount').value);
    if (!(amount > 0)){ alert('Amount must be more than 0.'); return; }
    const payload = {
      applicant_id: S.profileId,
      paid_on: $('apPayDate').value,
      payment_type: $('apPayType').value,
      amount: Math.round(amount * 100) / 100,
      or_number: clean($('apPayOr').value),
      notes: clean($('apPayNotes').value)
    };
    if (!payload.paid_on || !payload.payment_type){ alert('Date and payment type are required.'); return; }
    const { error } = await sb.from('applicant_payments').insert(payload);
    if (error){ alert('Could not save the payment. ' + error.message); return; }
    await logActivity(payload.applicant_id, 'payment_added', { amount: payload.amount, type: payload.payment_type });
    hideModal('apPayModal');
    await reload(['applicant_payments', 'applicant_activity']);
  }
  function openVoidModal(id){
    if (!S.isOwner) return;
    const p = S.payments.find(x => x.id === id);
    if (!p) return;
    S.voidId = id;
    $('apVoidForm').reset();
    $('apVoidIntro').textContent = `${p.payment_type} • ${peso(toCents(p.amount))} • ${fmtDate(p.paid_on)}. The payment stays in the ledger, struck through.`;
    showModal('apVoidModal');
  }
  async function voidPayment(){
    const p = S.payments.find(x => x.id === S.voidId);
    const reason = clean($('apVoidReason').value);
    if (!p || !reason) return;
    const { data, error } = await sb.from('applicant_payments').update({ voided: true, void_reason: reason }).eq('id', p.id).select();
    if (error || !data || !data.length){ alert('Could not void the payment. ' + (error ? error.message : 'Only the owner can void payments.')); return; }
    await logActivity(p.applicant_id, 'payment_voided', { amount: Number(p.amount), type: p.payment_type, reason });
    hideModal('apVoidModal');
    await reload(['applicant_payments', 'applicant_activity']);
  }

  // ---- Notes ----
  async function addNote(){
    const body = clean($('apNoteBody').value);
    if (!body || !S.profileId) return;
    const payload = { applicant_id: S.profileId, body, category: $('apNoteCategory').value, pinned: $('apNotePinned').checked };
    const { error } = await sb.from('applicant_notes').insert(payload);
    if (error){ alert('Could not save the note. ' + error.message); return; }
    await logActivity(payload.applicant_id, 'note_added', { body, pinned: payload.pinned });
    $('apNoteForm').reset();
    await reload(['applicant_notes', 'applicant_activity']);
  }
  function openNoteModal(id){
    const n = S.notes.find(x => x.id === id);
    if (!n || n.author !== S.userId) return;
    S.noteEditId = id;
    $('apNoteEditBody').value = n.body;
    $('apNoteEditCategory').value = n.category;
    $('apNoteEditPinned').checked = !!n.pinned;
    showModal('apNoteModal');
  }
  async function saveNoteEdit(){
    const n = S.notes.find(x => x.id === S.noteEditId);
    const body = clean($('apNoteEditBody').value);
    if (!n || !body) return;
    const payload = { body, category: $('apNoteEditCategory').value, pinned: $('apNoteEditPinned').checked };
    const { data, error } = await sb.from('applicant_notes').update(payload).eq('id', n.id).select();
    if (error || !data || !data.length){ alert('Could not save the note. ' + (error ? error.message : 'You can only edit your own notes.')); return; }
    await logActivity(n.applicant_id, 'note_edited', { body, pinned: payload.pinned });
    hideModal('apNoteModal');
    await reload(['applicant_notes', 'applicant_activity']);
  }
  async function deleteNote(id){
    const n = S.notes.find(x => x.id === id);
    if (!n || n.author !== S.userId) return;
    if (!confirm('Delete this note? This cannot be undone.')) return;
    const { data, error } = await sb.from('applicant_notes').delete().eq('id', id).select();
    if (error || !data || !data.length){ alert('Could not delete the note. ' + (error ? error.message : 'You can only delete your own notes.')); return; }
    await logActivity(n.applicant_id, 'note_deleted', { body: n.body });
    await reload(['applicant_notes', 'applicant_activity']);
  }

  // ---- Documents ----
  async function openDoc(bucket, path, downloadName){
    const opts = downloadName ? { download: downloadName } : undefined;
    const { data, error } = await sb.storage.from(bucket).createSignedUrl(path, 60, opts);
    if (error || !data){ alert('Could not open the file.'); return; }
    if (downloadName){
      const link = document.createElement('a');
      link.href = data.signedUrl;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } else {
      window.open(data.signedUrl, '_blank', 'noopener');
    }
  }
  const safeFileName = name => String(name || 'file').replace(/[^a-zA-Z0-9.\-_]/g, '_').slice(-120);
  async function uploadDoc(){
    const file = $('apDocFile').files[0];
    const aid = S.profileId;
    if (!file || !aid) return;
    if (file.size > 10 * 1024 * 1024){ alert('Files must be 10 MB or smaller.'); return; }
    const type = $('apDocType').value || 'other';
    const path = `${aid}/${Date.now()}-${type}--${safeFileName(file.name)}`;
    $('apDocStatus').textContent = 'Uploading…';
    const { error } = await sb.storage.from(BUCKET).upload(path, file);
    $('apDocStatus').textContent = '';
    if (error){ alert('Could not upload the file. ' + error.message); return; }
    await logActivity(aid, 'document_uploaded', { name: `${DOC_TYPES[type] || 'Document'}: ${file.name}` });
    $('apDocForm').reset();
    await loadProfileDocs();
    renderDocuments();
    await reload(['applicant_activity']);
  }
  async function replaceDoc(file){
    const aid = S.profileId;
    const path = S.replacePath;
    S.replacePath = null;
    if (!file || !aid || !path || !path.startsWith(aid + '/')) return;
    if (file.size > 10 * 1024 * 1024){ alert('Files must be 10 MB or smaller.'); return; }
    $('apDocStatus').textContent = 'Uploading…';
    const { error } = await sb.storage.from(BUCKET).upload(path, file, { upsert: true });
    $('apDocStatus').textContent = '';
    if (error){ alert('Could not replace the file. ' + error.message); return; }
    await logActivity(aid, 'document_replaced', { name: docLabel(path.split('/').pop()).type + ': ' + file.name });
    await loadProfileDocs();
    renderDocuments();
    await reload(['applicant_activity']);
  }

  // ---- Refresh and realtime ----
  // settings: also rebuild the Settings forms (only when tracks or payment
  // types changed, so the owner does not lose what they are typing).
  function refreshAll(settings = true){
    if (!S.ready) return;
    derive();
    renderStageFilters();
    renderDropdowns();
    renderList();
    renderProfile();
    renderOverview();
    if (settings) renderSettings();
    decorateAppRows();
  }
  async function reload(tables){
    try {
      await Promise.all(tables.map(t => LOADERS[t]()));
      if (tables.includes('applicant_activity')) await loadProfileActivity();
    } catch (err){
      console.error('Applicant tracking reload failed:', err);
    }
    refreshAll(tables.includes('processing_tracks') || tables.includes('payment_types'));
  }

  const pendingTables = new Set();
  const flushRealtime = debounce(() => {
    const tables = [...pendingTables];
    pendingTables.clear();
    if (tables.length) reload(tables);
  }, 300);
  function subscribe(){
    if (S.channel) return;
    S.channel = sb.channel('applicant-tracking');
    Object.keys(LOADERS).forEach(table => {
      S.channel.on('postgres_changes', { event: '*', schema: 'public', table }, () => { pendingTables.add(table); flushRealtime(); });
    });
    S.channel.subscribe();
  }

  // ---- Start / stop with the session ----
  async function start(user){
    S.userId = user.id;
    const [staffRes, ownerRes] = await Promise.all([sb.rpc('is_staff'), sb.rpc('is_owner')]);
    if (S.userId !== user.id) return;
    S.isStaff = staffRes.data === true;
    S.isOwner = ownerRes.data === true;
    document.querySelectorAll('.tab-btn[data-tab="overviewPanel"], .tab-btn[data-tab="settingsPanel"]').forEach(b => { b.hidden = !S.isOwner; });
    if (!S.isStaff){
      const notice = $('apNotice');
      notice.textContent = staffRes.error
        ? 'Applicant tracking could not be loaded. Please refresh the page.'
        : 'Save your name first (the "What\'s your name?" box), then refresh the page to use applicant tracking.';
      notice.hidden = false;
      return;
    }
    $('apNotice').hidden = true;
    try {
      await Promise.all(Object.values(LOADERS).map(load => load()));
    } catch (err){
      console.error('Applicant tracking load failed:', err);
      $('apNotice').textContent = 'Could not load applicant tracking data. Please refresh the page.';
      $('apNotice').hidden = false;
      return;
    }
    if (S.userId !== user.id) return;
    S.ready = true;
    subscribe();
    refreshAll();
  }

  function stop(){
    if (S.channel){ sb.removeChannel(S.channel); S.channel = null; }
    Object.assign(S, { userId: null, isStaff: false, isOwner: false, ready: false, profileId: null, drafts: {}, newTrack: null,
      tracks: [], paymentTypes: [], applicants: [], items: [], payments: [], notes: [], activity: [] });
    document.querySelectorAll('.tab-btn[data-tab="overviewPanel"], .tab-btn[data-tab="settingsPanel"]').forEach(b => { b.hidden = true; });
    $('apProfileView').hidden = true;
    $('apListView').hidden = false;
    $('applicantsPanel').classList.remove('is-profile');
    $('apTableBody').innerHTML = '';
    $('apCount').textContent = '';
    MY_MODALS.forEach(hideModal);
  }

  sb.auth.onAuthStateChange((event, session) => {
    if (!session){ if (S.userId) stop(); return; }
    if ((event === 'INITIAL_SESSION' || event === 'SIGNED_IN') && S.userId !== session.user.id){
      // Run outside the auth callback (supabase-js advice: no awaits inside it).
      setTimeout(() => start(session.user), 0);
    }
  });

  // ---- Events ----
  $('apDocType').innerHTML = Object.entries(DOC_TYPES).map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');

  setUpSearch('apSearch', () => renderList());
  setUpSearch('apPickSearch', () => renderPicker());
  ['apFilterDestination', 'apFilterPosition', 'apFilterStaff', 'apFilterTrack'].forEach(id => $(id).addEventListener('change', renderList));

  $('apStageFilters').addEventListener('click', e => {
    const btn = e.target.closest('[data-stage]');
    if (!btn) return;
    S.stage = btn.dataset.stage;
    $('apStageFilters').querySelectorAll('[data-stage]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
    renderList();
  });

  $('apTableBody').addEventListener('click', e => {
    const row = e.target.closest('tr.at-row');
    if (row) openProfile(row.dataset.id);
  });

  $('apNewBtn').addEventListener('click', () => { if (S.ready) openApplicantModal(null, null); });
  $('apFromAppBtn').addEventListener('click', () => {
    if (!S.ready) return;
    renderPicker();
    showModal('apPickModal');
  });
  $('apPickList').addEventListener('click', e => {
    const create = e.target.closest('[data-create-from]');
    if (create){ createFromApplication(create.dataset.createFrom); return; }
    const open = e.target.closest('[data-open]');
    if (open){ hideModal('apPickModal'); openProfile(open.dataset.open); }
  });
  $('apPickCancel').addEventListener('click', () => hideModal('apPickModal'));

  $('apEditCancel').addEventListener('click', () => hideModal('apEditModal'));
  $('apfJob').addEventListener('change', e => fillFromJob(e.target.value));
  ['apfCategory', 'apfDestination', 'apfTrack'].forEach(id => $(id).addEventListener('input', updateTrackHint));
  $('apfTrack').addEventListener('change', updateTrackHint);
  $('apEditForm').addEventListener('submit', e => { e.preventDefault(); withBusy(e.target, saveApplicant); });

  $('apBackBtn').addEventListener('click', closeProfile);
  $('apProfileView').addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const a = applicantById(S.profileId);
    switch (btn.dataset.action){
      case 'edit-applicant': if (a) openApplicantModal(a, null); break;
      case 'edit-item': openItemModal(btn.dataset.step, btn.dataset.item); break;
      case 'edit-passport': openPassportModal(); break;
      case 'edit-note': openNoteModal(btn.dataset.id); break;
      case 'delete-note': deleteNote(btn.dataset.id); break;
      case 'toggle-notes': S.showAllNotes = !S.showAllNotes; if (a) renderNotes(a); break;
      case 'void-payment': openVoidModal(btn.dataset.id); break;
      case 'doc-view': openDoc(btn.dataset.bucket, btn.dataset.path, null); break;
      case 'doc-download': openDoc(btn.dataset.bucket, btn.dataset.path, btn.dataset.name || 'document'); break;
      case 'doc-replace': S.replacePath = btn.dataset.path; $('apDocReplaceInput').value = ''; $('apDocReplaceInput').click(); break;
    }
  });
  $('apDocReplaceInput').addEventListener('change', e => replaceDoc(e.target.files[0]));
  $('apDocForm').addEventListener('submit', e => { e.preventDefault(); withBusy(e.target, uploadDoc); });

  $('apNoteForm').addEventListener('submit', e => { e.preventDefault(); withBusy(e.target, addNote); });
  $('apNoteCancel').addEventListener('click', () => hideModal('apNoteModal'));
  $('apNoteEditForm').addEventListener('submit', e => { e.preventDefault(); withBusy(e.target, saveNoteEdit); });

  $('apItemCancel').addEventListener('click', () => hideModal('apItemModal'));
  $('apItemStatus').addEventListener('change', () => {
    if ($('apItemStatus').value === 'done' && !$('apItemDone').value) $('apItemDone').value = today();
  });
  $('apItemForm').addEventListener('submit', e => { e.preventDefault(); withBusy(e.target, saveItem); });

  $('apAddPaymentBtn').addEventListener('click', openPaymentModal);
  $('apPayCancel').addEventListener('click', () => hideModal('apPayModal'));
  $('apPayForm').addEventListener('submit', e => { e.preventDefault(); withBusy(e.target, savePayment); });
  $('apVoidCancel').addEventListener('click', () => hideModal('apVoidModal'));
  $('apVoidForm').addEventListener('submit', e => { e.preventDefault(); withBusy(e.target, voidPayment); });

  $('apListCancel').addEventListener('click', () => hideModal('apListModal'));
  $('apListBody').addEventListener('click', e => {
    const open = e.target.closest('[data-open]');
    if (open){ hideModal('apListModal'); openProfile(open.dataset.open); }
  });

  // Overview interactions
  $('overviewPanel').addEventListener('click', e => {
    const tr = e.target.closest('[data-ov-track]');
    if (tr){ S.ovTrack = tr.dataset.ovTrack; renderOverview(); return; }
    const al = e.target.closest('[data-alert]');
    if (al){ openAlertList(Number(al.dataset.alert)); return; }
    const open = e.target.closest('[data-open]');
    if (open) openProfile(open.dataset.open);
  });

  // "Create profile" buttons added to the Applications tab
  $('appsTableBody').addEventListener('click', e => {
    const btn = e.target.closest('.at-profile-btn');
    if (!btn || !S.ready) return;
    const existing = S.applicants.find(a => a.application_id === btn.dataset.appId);
    if (existing) openProfile(existing.id);
    else {
      document.querySelector('.tab-btn[data-tab="applicantsPanel"]').click();
      createFromApplication(btn.dataset.appId);
    }
  });
  // The main script re-renders the Applications table whenever applications,
  // jobs or staff names reload: add the buttons again and refresh views that
  // show linked CVs, job titles or staff names.
  const afterExistingRender = debounce(() => { if (S.ready){ renderDropdowns(); renderList(); renderProfile(); } }, 150);
  new MutationObserver(() => { decorateAppRows(); afterExistingRender(); }).observe($('appsTableBody'), { childList: true });

  // A new user who just saved their name becomes staff: start the module.
  $('nameForm').addEventListener('submit', () => {
    setTimeout(async () => {
      if (S.isStaff) return;
      const { data } = await sb.auth.getSession();
      if (data.session){ S.userId = null; start(data.session.user); }
    }, 1200);
  });

  // Settings: tracks editor
  $('stTracks').addEventListener('input', e => {
    const form = e.target.closest('[data-track]');
    const field = e.target.dataset.tsField;
    if (!form || !field) return;
    const d = draftById(form.dataset.track);
    if (!d) return;
    const i = Number(e.target.dataset.step), j = Number(e.target.dataset.item);
    if (field === 'name') d.name = e.target.value;
    else if (field === 'code') d.code = e.target.value;
    else if (field === 'destinations') d.destinations = e.target.value;
    else if (field === 'active') d.active = e.target.checked;
    else if (field === 'category') d.categories = [...form.querySelectorAll('[data-ts-field="category"]:checked')].map(c => c.value);
    else if (field === 'step') d.steps[i].label = e.target.value;
    else if (field === 'item') d.steps[i].items[j].label = e.target.value;
    if (!d.dirty){
      d.dirty = true;
      const note = form.querySelector('.ts-foot .form-note');
      if (note) note.textContent = 'Unsaved changes';
    }
  });
  $('stTracks').addEventListener('click', e => {
    const btn = e.target.closest('[data-ts]');
    if (!btn) return;
    const form = btn.closest('[data-track]');
    const d = draftById(form.dataset.track);
    if (!d) return;
    const i = Number(btn.dataset.step), j = Number(btn.dataset.item);
    switch (btn.dataset.ts){
      case 'up': if (i > 0) [d.steps[i - 1], d.steps[i]] = [d.steps[i], d.steps[i - 1]]; break;
      case 'down': if (i < d.steps.length - 1) [d.steps[i + 1], d.steps[i]] = [d.steps[i], d.steps[i + 1]]; break;
      case 'remove-step': if (d.steps.length > 1) d.steps.splice(i, 1); break;
      case 'add-step': d.steps.push({ key: '', label: '', items: [{ key: '', label: '' }] }); break;
      case 'add-item': d.steps[i].items.push({ key: '', label: '' }); break;
      case 'remove-item': if (d.steps[i].items.length > 1) d.steps[i].items.splice(j, 1); break;
      case 'reset':
        if (d.isNew) S.newTrack = null; else delete S.drafts[d.id];
        renderSettings();
        return;
    }
    d.dirty = true;
    renderSettings();
  });
  $('stTracks').addEventListener('submit', e => {
    e.preventDefault();
    const form = e.target.closest('[data-track]');
    if (form) withBusy(form, () => saveTrack(form.dataset.track));
  });
  $('stAddTrackBtn').addEventListener('click', () => {
    if (!S.isOwner || S.newTrack) return;
    S.newTrack = { id: 'new', isNew: true, dirty: true, code: '', name: '', active: true, categories: [], destinations: '',
      steps: [{ key: '', label: 'Applied', items: [{ key: '', label: 'Applied' }] }, { key: '', label: 'Flight', items: [{ key: '', label: 'Flight' }] }] };
    renderSettings();
    const input = document.getElementById('tsName-new');
    if (input) input.focus();
  });

  // Settings: payment types
  $('stPaymentTypes').addEventListener('submit', e => {
    e.preventDefault();
    const form = e.target.closest('[data-pt]');
    if (!form) return;
    withBusy(form, async () => {
      const name = clean(form.querySelector('input[type=text]').value);
      if (!name) return;
      const { error } = await sb.from('payment_types').update({ name, active: form.querySelector('[data-pt-active]').checked }).eq('id', form.dataset.pt);
      if (error){ alert('Could not save the payment type. ' + error.message); return; }
      await reload(['payment_types']);
    });
  });
  $('stPaymentTypes').addEventListener('click', async e => {
    const btn = e.target.closest('[data-pt-move]');
    if (!btn) return;
    const form = btn.closest('[data-pt]');
    const list = S.paymentTypes;
    const i = list.findIndex(t => t.id === form.dataset.pt);
    const j = i + Number(btn.dataset.ptMove);
    if (i < 0 || j < 0 || j >= list.length) return;
    // Renumber every row so the order is always well defined.
    const order = [...list];
    [order[i], order[j]] = [order[j], order[i]];
    btn.disabled = true;
    const results = await Promise.all(order.map((t, k) => t.sort_order === k + 1 ? { error: null } : sb.from('payment_types').update({ sort_order: k + 1 }).eq('id', t.id)));
    const failed = results.find(r => r.error);
    if (failed) alert('Could not reorder. ' + failed.error.message);
    await reload(['payment_types']);
  });
  $('stAddTypeForm').addEventListener('submit', e => {
    e.preventDefault();
    withBusy(e.target, async () => {
      const name = clean($('stNewType').value);
      if (!name) return;
      const sortOrder = Math.max(0, ...S.paymentTypes.map(t => t.sort_order || 0)) + 1;
      const { error } = await sb.from('payment_types').insert({ name, sort_order: sortOrder });
      if (error){ alert(error.code === '23505' ? 'That payment type already exists.' : 'Could not add the payment type. ' + error.message); return; }
      $('stNewType').value = '';
      await reload(['payment_types']);
    });
  });

  // Owner-only panels: guard in code too (RLS is the real protection).
  document.querySelectorAll('.tab-btn[data-tab="overviewPanel"], .tab-btn[data-tab="settingsPanel"]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!S.isOwner){
        document.querySelector('.tab-btn[data-tab="applicantsPanel"]').click();
        return;
      }
      if (btn.dataset.tab === 'overviewPanel') renderOverview();
    });
  });

  // Escape closes this module's modals.
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const open = MY_MODALS.find(id => $(id).style.display === 'flex');
    if (open) hideModal(open);
  });

  // Read-only hook for checks in the browser console (data is already
  // visible to the logged-in user; RLS controls what is loaded).
  window.ApplicantTracking = Object.freeze({ state: S, refreshAll, openProfile, closeProfile });
})();
