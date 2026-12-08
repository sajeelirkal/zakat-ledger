import { allSummaries, staleEntries, contribution, goldPricePerGram, silverPricePerGram,
  NISAB_GRAMS, ASSET_KINDS, MONEY_KINDS } from './calc.js';
import { fetchFx, fetchMetalPerGram } from './rates.js';
import { muharramFirstIso, hijriYearOf, addDaysIso, daysBetween } from './hijri.js';

// ---------- helpers ----------
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => new Date().toISOString().slice(0, 10);
const uuid = () => crypto.randomUUID();
const fmtRate = r => (r == null || r === '' ? '—' : String(+Number(r).toPrecision(6)));
const fdate = d => (d ? new Date(`${d}T00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function money(n, cur) {
  if (n == null || Number.isNaN(n)) return '—';
  const v = Math.abs(n) < 0.005 ? 0 : n;
  try { return new Intl.NumberFormat('en-GB', { style: 'currency', currency: cur, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v); }
  catch { return `${v.toFixed(2)} ${cur}`; }
}
const fieldError = (msg, field) => Object.assign(new Error(msg), { field });
function num(v, label, { allowNegative = false, field } = {}) {
  const n = Number(v);
  if (v === '' || v == null || !Number.isFinite(n) || (!allowNegative && n < 0)) throw fieldError(`${label}: enter a number${allowNegative ? '' : ' of 0 or more'}.`, field);
  return n;
}

// ---------- state & persistence ----------
const docs = {};                       // key -> { data, rev }
const ui = { year: null, view: 'year', q: '', from: '', to: '', stub: null, focus: null, loadError: null };
// Year docs ordered by their window start (Hijri and Gregorian numbers aren't comparable).
const yearStart = y => y.startDate ?? `${y.year}-01-01`;
const yearDocsByStart = () => Object.keys(docs).filter(k => k.startsWith('year:'))
  .map(k => docs[k].data).sort((a, b) => yearStart(a).localeCompare(yearStart(b)) || a.year - b.year);
const years = () => yearDocsByStart().map(y => y.year);
// ponytail: years() re-sorts per call (~10x/render); cache if year count ever matters.
const yearAt = (v, off) => { const ys = years(); return ys[ys.indexOf(v) + off]; };
const prevYearOf = v => yearAt(v, -1);
const nextYearOf = v => yearAt(v, 1);
const label = (calendar, year) => calendar === 'hijri' ? `${year} AH` : String(year);
const yearLabelOf = v => label(docs[`year:${v}`]?.data?.calendar, v);
const inYear = (y, iso) => !iso || (iso >= yearStart(y) && iso <= (y.endDate ?? `${y.year}-12-31`));
const settings = () => docs.settings.data;
const Y = () => docs[`year:${ui.year}`]?.data;
const summaries = (override) => allSummaries(years().map(v => (override && v === override.year ? override : docs[`year:${v}`].data)));
const memberName = (y, id) => y.members.find(m => m.id === id)?.name ?? '(removed)';

async function fetchDocs() {
  const r = await fetch('/api/docs');
  if (!r.ok) throw new Error('The server did not return your data.');
  const list = await r.json();
  for (const k in docs) delete docs[k];
  for (const d of list) {
    if (d.key.startsWith('year:')) d.data.silver ??= [];   // years created before silver existed
    docs[d.key] = { data: d.data, rev: d.rev };
  }
  docs.settings ??= { data: { defaultBaseCurrency: 'GBP', defaultCalendar: 'gregorian', currencies: ['GBP', 'INR'] }, rev: 0 };
}

// Views live in the URL hash (#year, #family, #past, #settings; #record opens a new payment).
function route() {
  const h = location.hash.slice(1);
  if (h !== 'record' && !VIEWS[h] && h) return; // in-page anchors keep the view and any open form
  ui.stub = null;
  if (h === 'record') { ui.view = 'year'; ui.stub = 'new'; } else ui.view = VIEWS[h] ? h : 'year';
}
const clearRecordHash = () => { if (location.hash === '#record') history.replaceState(null, '', '#year'); };
function go(view) {
  if (location.hash.slice(1) === view) { route(); render(); } else location.hash = view;
}

async function load() {
  route();
  try { await fetchDocs(); ui.loadError = null; } catch (e) { ui.loadError = e; render(); return; }
  if (!years().includes(ui.year)) {
    const cy = new Date().getFullYear();
    ui.year = years().includes(cy) ? cy : years().at(-1) ?? null;
  }
  render();
}

// One write. Resolves false on a revision conflict (another tab saved first).
async function put(key, data) {
  const r = await fetch(`/api/docs/${encodeURIComponent(key)}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data, rev: docs[key]?.rev ?? 0 }),
  });
  const body = await r.json().catch(() => ({}));
  if (r.status === 409) return false;
  if (!r.ok) throw new Error(body.error || 'Could not save.');
  docs[key] = { data, rev: body.rev };
  return true;
}

// Apply fn to a fresh copy and save. On a conflict, reload and re-apply once, so the change is not lost.
async function mutate(key, fresh, fn) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const d = structuredClone(fresh());
    if ((await fn(d)) === false) return false;
    if (key.startsWith('year:')) backfillSeq(d);
    if (await put(key, d)) { render(); return true; }
    await fetchDocs();
  }
  throw new Error('This changed in another tab at the same moment. Your change was not saved; please try again.');
}
const updateYear = fn => mutate(`year:${ui.year}`, Y, fn);
const updateSettings = fn => mutate('settings', settings, fn);

async function resolveFx(cur, base, date, mode, entered) {
  if (cur === base) return 1;
  if (entered !== '' && entered != null) return num(entered, 'Exchange rate', { field: 'fxRate' });
  if (mode === 'manual') throw fieldError(`Enter the exchange rate: how many ${base} is 1 ${cur} worth?`, 'fxRate');
  return fetchFx(cur, base, date);
}

// ---------- payments: serials and running balance ----------
const byDate = (a, b) => String(a.date).localeCompare(String(b.date));
function seqMap(y) {
  const m = new Map(), used = new Set();
  for (const p of y.payments) if (p.seq) { m.set(p.id, p.seq); used.add(p.seq); }
  let n = 0;
  for (const p of [...y.payments].filter(p => !p.seq).sort(byDate)) {
    do n++; while (used.has(n));
    used.add(n); m.set(p.id, n);
  }
  return m;
}
function backfillSeq(y) { const m = seqMap(y); for (const p of y.payments) p.seq = m.get(p.id); }
const serial = (y, seq) => `${yearLabelOf(y.year)}·${String(seq).padStart(3, '0')}`;
function ledger(y, s) {
  const m = seqMap(y);
  let bal = s.payable;
  return [...y.payments].sort((a, b) => byDate(a, b) || m.get(a.id) - m.get(b.id))
    .map(p => { const before = bal; bal = before - p.baseAmount; return { p, seq: m.get(p.id), before, after: bal }; });
}

// ---------- year health (what is missing or provisional) ----------
const entered = e => !!e.date || Number(e.amount) > 0;
function health(y, s) {
  const active = new Set(y.members.filter(m => m.active).map(m => m.id));
  const assets = ASSET_KINDS.flatMap(k => y[k].filter(e => active.has(e.memberId)).map(e => ({ kind: k, e })));
  const state = id => {
    const mine = assets.filter(a => a.e.memberId === id);
    if (!mine.length) return 'none';
    const d = mine.filter(a => entered(a.e)).length;
    return d === 0 ? 'empty' : d < mine.length ? 'partial' : 'ok';
  };
  const nisabSet = Number(y.nisab.threshold) > 0;
  const nisabFuture = y.nisab.mode === 'market' && !!y.nisab.date && y.nisab.date > today();
  const unentered = s.rows.filter(r => ['empty', 'none'].includes(state(r.member.id)));
  const outside = y.payments.filter(p => p.date && !inYear(y, p.date));
  return {
    total: assets.length, done: assets.filter(a => entered(a.e)).length, state, nisabSet, nisabFuture, outside,
    provisional: !nisabSet || nisabFuture || unentered.length > 0 || assets.some(a => !entered(a.e)) || Number.isNaN(s.carryIn),
  };
}

// ---------- entry kinds ----------
const input = (name, label, v, attrs = '') => `<label class="field"><span>${label}</span><input name="${name}" value="${esc(v)}" ${attrs}></label>`;
const select = (name, label, opts, v, attrs = '') => `<label class="field"><span>${label}</span><select name="${name}" ${attrs}>${opts.map(o => {
  const [val, txt] = Array.isArray(o) ? o : [o, o];
  return `<option value="${esc(val)}" ${String(val) === String(v) ? 'selected' : ''}>${esc(txt)}</option>`;
}).join('')}</select></label>`;
const hint = t => `<p class="hint">${t}</p>`;
const opts = list => list.map(v => `<option value="${esc(v)}">`).join('');
const currencyOpts = cur => [...new Set([...settings().currencies, cur].filter(Boolean))];

// Exchange-rate controls; hidden while the entry is in the base currency.
function fxBlock(base, e, from) {
  return `<fieldset class="fx" data-fx ${from ? `data-from="${esc(from)}"` : ''}>
    <legend data-fx-label>Exchange rate</legend>
    <div class="row2">
      ${select('fxMode', 'Rate source', [['market', 'Market rate on that date'], ['manual', 'I’ll enter the rate']], e.fxMode ?? 'market', 'data-clears-fx')}
      <label class="field"><span data-fx-q>Rate</span><input name="fxRate" type="number" step="any" min="0" inputmode="decimal" value="${esc(e.fxRate ?? '')}" placeholder="Auto"></label>
    </div>
    <p class="hint" data-fx-note>The rate is saved with the entry and only changes when you edit it.</p>
  </fieldset>`;
}

function moneyFields(e, { amount = true } = {}) {
  return `<div class="row2">
      ${amount ? input('amount', 'Amount', e.amount || '', 'type="number" step="any" min="0" inputmode="decimal" required') : ''}
      ${select('currency', 'Currency', currencyOpts(e.currency), e.currency, 'data-clears-fx')}
    </div>
    ${input('date', 'Date of balance', e.date, 'type="date" data-clears-fx required')}
    ${fxBlock(null, e)}`;
}

// Metals: purity is karat (of 24) for gold, millesimal fineness (of 1000) for silver.
const METAL = {
  gold: { api: 'xau', key: 'karat', max: 24, name: 'Karat', priceLabel: 'Gold price',
    options: [[24, '24K'], [22, '22K'], [18, '18K']] },
  silver: { api: 'xag', key: 'fineness', max: 1000, name: 'Fineness', priceLabel: 'Silver price',
    options: [[999, '999 fine'], [925, '925 sterling'], [800, '800 coin']] },
};
const isMetal = kind => kind in METAL;
const cap = s => s[0].toUpperCase() + s.slice(1);
// Shared entry form for both metals.
const metalFields = (kind, e) => {
  const m = METAL[kind], custom = !m.options.some(([v]) => Number(e[m.key]) === v);
  return `<div class="row2">${input('grams', 'Weight (grams)', e.grams, 'type="number" min="0" step="any" inputmode="decimal" required')}
      ${select(m.key, 'Purity', [...m.options, ['custom', 'Other']], custom ? 'custom' : e[m.key], 'data-clears-price')}</div>
    <label class="field" data-custom-purity><span>${m.name}</span><input name="custom${cap(m.key)}" type="number" min="1" max="${m.max}" step="any" value="${custom ? esc(e[m.key]) : ''}" data-clears-price></label>
    <div class="row2">${select('currency', 'Price currency', currencyOpts(e.currency), e.currency, 'data-clears-fx')}
      ${input('date', 'Valued on', e.date, 'type="date" data-clears-fx required')}</div>
    <div class="row2">${select('rateMode', m.priceLabel, [['market', 'Market price that day'], ['manual', 'I’ll enter the price']], e.rateMode, 'data-clears-price')}
      <label class="field"><span>Price per gram</span><input name="pricePerGram" type="number" min="0" step="any" value="${esc(e.pricePerGram ?? '')}" placeholder="Auto"></label></div>
    ${fxBlock(null, e)}
    ${input('notes', 'Description', e.notes, 'placeholder="Coins, jewellery…"')}`;
};

const KIND = {
  banks: { label: 'Bank account', plural: 'Bank accounts', add: 'Add bank account', text: ['name', 'notes'],
    fields: e => input('name', 'Bank / account name', e.name, 'required') + moneyFields(e) + input('notes', 'Account type or notes', e.notes) },
  cash: { label: 'Cash', plural: 'Cash', add: 'Add cash', text: ['notes'],
    fields: e => moneyFields(e) + input('notes', 'Where it’s kept / notes', e.notes) },
  investments: { label: 'Investment', plural: 'Investments', add: 'Add investment', text: ['name', 'type'],
    fields: e => `<div class="row2">${input('name', 'Investment name', e.name, 'required')}${input('type', 'Type', e.type, 'list="invTypes"')}</div>
      ${moneyFields(e)}
      ${input('zakatablePct', 'Share that counts for Zakat (%)', e.zakatablePct ?? 100, 'type="number" min="0" max="100" step="any" required')}
      ${hint('100% counts the full value. Lower it only if your family counts part of this investment.')}` },
  gold: { label: 'Gold', plural: 'Gold', add: 'Add gold', text: ['notes'], fields: e => metalFields('gold', e) },
  silver: { label: 'Silver', plural: 'Silver', add: 'Add silver', text: ['notes'], fields: e => metalFields('silver', e) },
  deductions: { label: 'Debt', plural: 'Debts', add: 'Add debt', text: ['description', 'category'],
    fields: (e, y) => `${input('description', 'What is owed', e.description, 'required')}
      ${select('category', 'Type', [['loan', 'Loan'], ['card', 'Credit card balance not yet billed']], e.category)}
      <fieldset class="checks"><legend>Whose debt is it?</legend>
        ${y.members.filter(m => m.active).map(m => `<label class="check"><input type="checkbox" name="memberIds" value="${m.id}" ${e.memberIds?.includes(m.id) ? 'checked' : ''}> ${esc(m.name)}</label>`).join('') || '<p class="hint">No active members.</p>'}
        ${hint('Shared debts are split equally between the people ticked.')}</fieldset>
      ${moneyFields(e)}` },
};

function describe(y, kind, e) {
  switch (kind) {
    case 'banks': return [e.name, e.notes].filter(Boolean).join(' · ');
    case 'cash': return e.notes || 'Cash';
    case 'investments': return `${e.name}${e.type ? ` (${e.type})` : ''}${Number(e.zakatablePct) !== 100 ? ` · ${e.zakatablePct}% counts` : ''}`;
    case 'gold': return `${e.grams} g, ${e.karat}K${e.notes ? ` · ${e.notes}` : ''}`;
    case 'silver': return `${e.grams} g, ${e.fineness} fine${e.notes ? ` · ${e.notes}` : ''}`;
    case 'deductions': return e.description;
  }
}

// ---------- dialogs, toasts, confirmations ----------
function toast(msg, { kind = 'ok', undo } = {}) {
  const box = $('#toasts');
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.setAttribute('role', kind === 'err' ? 'alert' : 'status');
  t.innerHTML = `<span>${esc(msg)}</span>`;
  const btn = (label, fn) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'toast-btn', textContent: label });
    b.onclick = () => { t.remove(); fn?.(); };
    t.append(b);
  };
  if (undo) btn('Undo', () => run(undo));
  if (kind === 'err') btn('Dismiss');
  else setTimeout(() => t.remove(), undo ? 9000 : 5000);
  box.append(t);
  while (box.children.length > 3) box.firstElementChild.remove();
}

const closeDrawer = () => $('#drawer').close();
const closeModal = () => $('#modal').close();
const X = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;

function showDrawer({ title, sub, body, wide = false }) {
  const d = $('#drawer');
  d.className = `drawer ${wide ? 'wide' : ''}`;
  d.innerHTML = `<div class="pane-head">
      <div><h2 id="drawerTitle">${title}</h2>${sub ? `<p class="sub">${sub}</p>` : ''}</div>
      <button type="button" class="icon-btn" data-action="closeDrawer" aria-label="Close">${X}</button>
    </div>
    <div class="pane-body">${body}</div>`;
  d.showModal();
  const f = d.querySelector('form');
  if (f) { syncForm(f); f.querySelector('input:not([type=hidden]),select')?.focus(); }
}

function showModal({ title, body }) {
  const d = $('#modal');
  d.innerHTML = `<div class="pane-head"><h2 id="modalTitle">${title}</h2>
    <button type="button" class="icon-btn" data-action="closeModal" aria-label="Close">${X}</button></div>
    <div class="pane-body">${body}</div>`;
  d.showModal();
}

function askConfirm({ title, message, confirmLabel = 'Delete', danger = true, requireText }) {
  const d = $('#confirm');
  d.innerHTML = `<form id="confirmForm" method="dialog">
      <div class="pane-head"><h2 id="confirmTitle">${title}</h2></div>
      <div class="pane-body">
        <p>${message}</p>
        ${requireText ? `<label class="field"><span>Type <b>${esc(requireText)}</b> to confirm</span>
          <input name="phrase" autocomplete="off" autofocus><small class="field-error" hidden>That doesn’t match.</small></label>` : ''}
        <div class="pane-actions">
          <button class="btn" value="no" formnovalidate>Cancel</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" value="yes">${esc(confirmLabel)}</button>
        </div>
      </div></form>`;
  const form = d.querySelector('form');
  form.addEventListener('submit', ev => {
    if (requireText && ev.submitter?.value === 'yes' && form.phrase.value.trim() !== requireText) {
      ev.preventDefault();
      form.querySelector('.field-error').hidden = false;
    }
  });
  return new Promise(resolve => {
    d.onclose = () => resolve(d.returnValue === 'yes');
    d.showModal();
  });
}

// Show/hide the exchange-rate and custom-karat fields to match the form.
function syncForm(f) {
  const base = Y()?.baseCurrency;
  f.querySelectorAll('[data-fx]').forEach(box => {
    const cur = box.dataset.from || f.currency?.value;
    box.hidden = !cur || cur === base;
    const q = box.querySelector('[data-fx-q]');
    if (q) q.textContent = `1 ${cur} is worth how many ${base}?`;
  });
  const cp = f.querySelector('[data-custom-purity]');
  if (cp) cp.hidden = f[METAL[f.dataset.kind].key].value !== 'custom';
  if (f.id === 'stubForm') stubPreview(f);
}

function showFormError(form, e, msg) {
  form.querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
  const box = form.querySelector('[data-form-error]');
  if (!box) return toast(msg, { kind: 'err' });
  box.textContent = msg;
  box.hidden = false;
  const field = e.field && form.elements[e.field];
  if (field?.focus) { field.setAttribute('aria-invalid', 'true'); field.focus(); }
}
const formError = '<p class="form-error" data-form-error role="alert" hidden></p>';

// ---------- asset, debt and member drawers ----------
function openEntry(kind, id, memberId) {
  const y = Y();
  const e = id ? y[kind].find(x => x.id === id) : {
    memberId, currency: y.baseCurrency, date: today(), fxMode: 'market',
    zakatablePct: 100, karat: 22, rateMode: 'market', category: 'loan', memberIds: memberId ? [memberId] : [],
  };
  showDrawer({
    title: `${id ? 'Edit' : 'Add'} ${KIND[kind].label.toLowerCase()}`,
    sub: e.memberId ? esc(memberName(y, e.memberId)) : '',
    body: `<form id="entryForm" data-kind="${kind}" data-id="${id ?? ''}" novalidate>
      <input type="hidden" name="memberId" value="${esc(e.memberId ?? '')}">
      ${formError}
      <div class="form-stack">${KIND[kind].fields(e, y)}</div>
      <p class="hint">Need today’s prices first? <button type="button" class="link" data-action="fetchRates">Fetch market rates</button></p>
      <div class="pane-actions"><button type="button" class="btn" data-action="closeDrawer">Cancel</button>
        <button class="btn primary" type="submit">${id ? 'Save changes' : KIND[kind].add}</button></div>
    </form>`,
  });
}

const purityOf = (f, m) => (f[m.key] === 'custom' ? num(f['custom' + cap(m.key)], m.name, { field: 'custom' + cap(m.key) }) : Number(f[m.key]));
async function metalPrice(f, kind, cur, date, purity) {
  if (f.rateMode === 'manual' || f.pricePerGram !== '') return num(f.pricePerGram, 'Price per gram', { field: 'pricePerGram' });
  const m = METAL[kind];
  const spot = await fetchMetalPerGram(m.api, cur, date);
  return kind === 'gold' ? goldPricePerGram(spot, purity) : silverPricePerGram(spot, purity);
}
const need = (v, label, field) => { if (!String(v ?? '').trim()) throw fieldError(`${label} is needed.`, field); };

async function submitEntry(form) {
  const kind = form.dataset.kind, id = form.dataset.id;
  const fd = new FormData(form), f = Object.fromEntries(fd);
  const saved = await updateYear(async y => {
    const old = y[kind].find(x => x.id === id);
    const e = { ...old, id: old?.id ?? uuid() };
    for (const k of KIND[kind].text) e[k] = (f[k] ?? '').trim();
    if (kind === 'banks') need(e.name, 'Account name', 'name');
    if (kind === 'investments') need(e.name, 'Investment name', 'name');
    if (kind === 'deductions') need(e.description, 'What is owed', 'description');
    need(f.date, 'A date', 'date');
    if (ASSET_KINDS.includes(kind)) e.memberId = f.memberId;
    Object.assign(e, { currency: f.currency, date: f.date, fxMode: f.fxMode });
    if (isMetal(kind)) {
      const m = METAL[kind];
      e.grams = num(f.grams, 'Weight', { field: 'grams' });
      e[m.key] = purityOf(f, m);
      if (!(e[m.key] > 0 && e[m.key] <= m.max)) throw fieldError(`${m.name} must be between 1 and ${m.max}.`, 'custom' + cap(m.key));
      e.rateMode = f.rateMode;
      e.pricePerGram = await metalPrice(f, kind, e.currency, e.date, e[m.key]);
      e.amount = e.grams * e.pricePerGram;
    } else e.amount = num(f.amount, 'Amount', { field: 'amount' });
    if (kind === 'investments') {
      e.zakatablePct = num(f.zakatablePct, 'Share that counts', { field: 'zakatablePct' });
      if (e.zakatablePct > 100) throw fieldError('The share can’t be more than 100%.', 'zakatablePct');
    }
    if (kind === 'deductions') {
      e.memberIds = fd.getAll('memberIds');
      if (!e.memberIds.length) throw new Error('Tick at least one person this debt belongs to.');
    }
    e.fxRate = await resolveFx(e.currency, y.baseCurrency, e.date, e.fxMode, f.fxRate);
    e.fxBase = y.baseCurrency;
    e.baseAmount = e.amount * e.fxRate;
    y[kind] = old ? y[kind].map(x => (x.id === id ? e : x)) : [...y[kind], e];
  });
  if (saved === false) return;
  closeDrawer();
  toast(id ? 'Changes saved.' : `${KIND[kind].label} added.`);
}

async function fetchRatesIntoForm(_, btn) {
  const form = $('#entryForm'), y = Y(), f = Object.fromEntries(new FormData(form));
  if (btn) btn.textContent = 'Fetching…';
  try {
    if (form.pricePerGram && f.rateMode === 'market' && isMetal(form.dataset.kind)) {
      const kind = form.dataset.kind, m = METAL[kind];
      form.pricePerGram.value = +(await metalPrice(f, kind, f.currency, f.date, purityOf(f, m))).toFixed(4);
    }
    if (f.currency !== y.baseCurrency) form.fxRate.value = await fetchFx(f.currency, y.baseCurrency, f.date);
    toast('Market rates filled in.');
  } finally { if (btn?.isConnected) btn.textContent = 'Fetch market rates'; }
}

function openMember(id) {
  const m = id ? Y().members.find(x => x.id === id) : { active: true };
  showDrawer({
    title: `${id ? 'Edit' : 'Add'} family member`,
    body: `<form id="memberForm" data-id="${id ?? ''}" novalidate>
      ${formError}
      <div class="form-stack">${input('name', 'Name', m.name, 'required')}${input('relationship', 'Relationship (optional)', m.relationship)}
      <label class="check"><input type="checkbox" name="active" ${m.active ? 'checked' : ''}> Include in ${Y().year}’s calculation</label></div>
      <div class="pane-actions"><button type="button" class="btn" data-action="closeDrawer">Cancel</button>
        <button class="btn primary" type="submit">${id ? 'Save changes' : 'Add member'}</button></div>
    </form>`,
  });
}

async function submitMember(form) {
  const f = Object.fromEntries(new FormData(form)), id = form.dataset.id;
  need(f.name, 'A name', 'name');
  const saved = await updateYear(y => {
    const m = { id: id || uuid(), name: f.name.trim(), relationship: f.relationship.trim(), active: f.active === 'on' };
    y.members = id ? y.members.map(x => (x.id === id ? m : x)) : [...y.members, m];
  });
  if (saved === false) return;
  closeDrawer();
  toast(id ? 'Member updated.' : `${f.name.trim()} added.`);
}

// Bulk balance entry for every copied account (year start).
function openBulk() {
  const y = Y(), B = y.baseCurrency, s = summaries().get(y.year), h = health(y, s);
  const active = y.members.filter(m => m.active);
  const rows = active.flatMap(m => ASSET_KINDS.flatMap(kind => y[kind].filter(e => e.memberId === m.id).map(e => ({ m, kind, e }))));
  showDrawer({
    title: `Enter ${yearLabelOf(y.year)} balances`, wide: true,
    sub: `${h.done} of ${plural(h.total, 'account')} entered. Leave a row blank to skip it.`,
    body: rows.length ? `<form id="bulkForm" novalidate>
      ${formError}
      <div class="row2 narrow">${input('defaultDate', 'Date of these balances', today(), 'type="date" required')}</div>
      <table class="table bulk"><thead><tr><th scope="col">Person</th><th scope="col">Account</th><th scope="col">Amount</th><th scope="col">Date (if different)</th></tr></thead><tbody>
      ${rows.map(({ m, kind, e }) => `<tr${entered(e) ? '' : ' class="todo"'}>
        <td>${esc(m.name)}</td>
        <td>${esc(KIND[kind].label)}: ${esc(describe(y, kind, e))}${isMetal(kind) ? `<small class="muted">Price: ${e.rateMode === 'manual' ? 'your price' : 'market price that day'}</small>` : ''}</td>
        <td><label class="inline-money"><span class="sr-only">${isMetal(kind) ? 'Grams' : 'Amount'} for ${esc(describe(y, kind, e))}</span>
          <input name="amt:${kind}:${e.id}" type="number" step="any" min="0" inputmode="decimal" value="${!entered(e) ? '' : isMetal(kind) ? esc(e.grams ?? '') : esc(e.amount)}" ${isMetal(kind) && !entered(e) && e.grams ? `placeholder="${esc(e.grams)} last year"` : ''}>
          <span class="unit">${isMetal(kind) ? 'g' : esc(e.currency)}</span></label></td>
        <td><input name="date:${kind}:${e.id}" type="date" value="${esc(e.date)}" aria-label="Date for ${esc(describe(y, kind, e))}"></td></tr>`).join('')}
      </tbody></table>
      <p class="hint">Market exchange rates and metal prices are fetched for each date when you save.</p>
      <div class="pane-actions"><button type="button" class="btn" data-action="closeDrawer">Cancel</button>
        <button class="btn primary" type="submit">Save balances</button></div>
    </form>` : `<p>No accounts yet. Add accounts for each person on <b>Family &amp; wealth</b>.</p>`,
  });
}

async function submitBulk(form) {
  const f = Object.fromEntries(new FormData(form));
  need(f.defaultDate, 'A date for these balances', 'defaultDate');
  let changed = 0;
  const saved = await updateYear(async y => {
    changed = 0;
    for (const kind of ASSET_KINDS) for (const e of y[kind]) {
      const raw = f[`amt:${kind}:${e.id}`];
      if (raw == null || raw === '') continue;
      const field = `amt:${kind}:${e.id}`;
      const date = f[`date:${kind}:${e.id}`] || f.defaultDate;
      const v = num(raw, `${KIND[kind].label} “${describe(y, kind, e)}”`, { field });
      const same = entered(e) && e.date === date && (isMetal(kind) ? Number(e.grams) === v : Number(e.amount) === v) && e.fxBase === y.baseCurrency;
      if (same) continue;
      e.date = date;
      if (isMetal(kind)) {
        e.grams = v;
        if (e.rateMode !== 'manual' || !e.pricePerGram) {
          if (e.rateMode === 'manual') throw fieldError(`${KIND[kind].label} “${describe(y, kind, e)}” uses your own price, but none is set. Edit it on Family & wealth.`, field);
          e.pricePerGram = await metalPrice({ rateMode: 'market' }, kind, e.currency, date, e[METAL[kind].key]);
        }
        e.amount = e.grams * e.pricePerGram;
      } else e.amount = v;
      e.fxMode ??= 'market';
      e.fxRate = await resolveFx(e.currency, y.baseCurrency, date, e.fxMode === 'manual' && e.fxRate ? 'manual' : 'market', e.fxMode === 'manual' ? e.fxRate : '');
      e.fxBase = y.baseCurrency;
      e.baseAmount = e.amount * e.fxRate;
      changed++;
    }
    if (!changed) return false;
  });
  closeDrawer();
  toast(saved === false ? 'Nothing changed.' : `${plural(changed, 'balance')} saved.`);
}

// ---------- payments (the stub form) ----------
function knownValues(field, extra = []) {
  return [...new Set([...extra, ...years().flatMap(v => docs[`year:${v}`].data.payments.map(p => p[field]))].filter(Boolean))].sort();
}
function fillDatalists() {
  $('#payees').innerHTML = opts(knownValues('paidTo'));
  $('#recipCats').innerHTML = opts(knownValues('recipientCategory', ['Individual in need', 'Charity', 'Organisation', 'Mosque', 'Relative', 'Debt relief']));
  $('#methods').innerHTML = opts(knownValues('method', ['Bank transfer', 'Cash', 'Card', 'Cheque', 'Online platform', 'UPI']));
}

function stubForm(y, s, row) {
  const B = y.baseCurrency, p = row?.p;
  const e = p ?? { currency: B, date: today(), fxMode: 'market' };   // no method prefill: it filters the datalist and hides the other options
  const before = row ? row.before : s.remaining;
  return `<form id="stubForm" class="stub stub-form" data-id="${p?.id ?? ''}" data-before="${before}" novalidate>
    <h3 class="stub-form-title">${p ? `Edit payment No. ${serial(y, row.seq)}` : `Record payment · ${yearLabelOf(y.year)} pool`}</h3>
    ${formError}
    <div class="row2 amount-row">
      ${input('amount', 'Amount given', e.amount ?? '', 'type="number" step="0.01" min="0" inputmode="decimal" required')}
      ${select('currency', 'Currency', currencyOpts(e.currency), e.currency, 'data-clears-fx')}
    </div>
    ${input('paidTo', 'Paid to', e.paidTo, 'list="payees" required autocomplete="off"')}
    ${input('date', 'Date', e.date, 'type="date" data-clears-fx required')}
    <p class="field-note" data-date-warn hidden>This date isn’t in ${yearLabelOf(y.year)}. It will still count toward the ${yearLabelOf(y.year)} pool.</p>
    <div class="row2">
      ${input('recipientCategory', 'Category', e.recipientCategory, 'list="recipCats"')}
      ${input('method', 'Method', e.method, 'list="methods"')}
    </div>
    ${fxBlock(B, e)}
    <details class="more" ${e.reference || e.notes ? 'open' : ''}><summary>More details</summary>
      <div class="form-stack">${input('reference', 'Reference or receipt number', e.reference)}${input('notes', 'Notes', e.notes)}</div>
    </details>
    <dl class="stub-bal live" aria-live="polite">
      <div><dt>Before</dt><dd>${money(before, B)}</dd></div>
      <div><dt>Given</dt><dd data-given>${money(0, B)}</dd></div>
      <div class="after"><dt>After</dt><dd data-after>${money(before, B)}</dd></div>
    </dl>
    <div class="stub-form-actions"><button type="button" class="btn" data-action="cancelStub">Cancel</button>
      <button class="btn primary" type="submit">${p ? 'Save changes' : 'Save payment'}</button></div>
  </form>`;
}

function stubPreview(f) {
  const y = Y(), B = y.baseCurrency;
  const before = Number(f.dataset.before);
  const rate = f.currency.value === B ? 1 : Number(f.fxRate.value) || null;
  const amt = Number(f.amount.value) || 0;
  const given = rate == null ? null : amt * rate;
  f.querySelector('[data-given]').textContent = given == null ? 'Needs a rate' : money(given, B);
  f.querySelector('[data-after]').textContent = given == null ? '—' : money(before - given, B);
  f.querySelector('[data-date-warn]').hidden = !f.date.value || inYear(y, f.date.value);
}

// Fill the market rate as soon as a foreign currency or date is chosen, so "After" stays live.
async function autoRate(f) {
  const y = Y(), B = y.baseCurrency, note = f.querySelector('[data-fx-note]');
  if (f.currency.value === B || f.fxMode.value !== 'market' || !f.date.value) return;
  note.textContent = 'Fetching the market rate…';
  try {
    f.fxRate.value = await fetchFx(f.currency.value, B, f.date.value);
    note.textContent = 'Market rate filled in. It is saved with this payment.';
  } catch (e) {
    f.fxMode.value = 'manual';
    note.textContent = `${e.message} Enter the rate yourself.`;
  }
  stubPreview(f);
}

async function submitStub(form) {
  const id = form.dataset.id;
  const f = Object.fromEntries(new FormData(form));
  const amount = num(f.amount, 'Amount given', { field: 'amount' });
  if (!amount) throw fieldError('Amount given must be more than 0.', 'amount');
  need(f.paidTo, 'Who it was paid to', 'paidTo');
  need(f.date, 'A date', 'date');
  let savedId = id;
  const saved = await updateYear(async y => {
    const old = y.payments.find(x => x.id === id);
    const e = { ...old, id: old?.id ?? uuid(), amount, currency: f.currency, date: f.date, fxMode: f.fxMode };
    for (const k of ['paidTo', 'recipientCategory', 'method', 'reference', 'notes']) e[k] = (f[k] ?? '').trim();
    e.fxRate = await resolveFx(e.currency, y.baseCurrency, e.date, e.fxMode, f.fxRate);
    e.fxBase = y.baseCurrency;
    e.baseAmount = e.amount * e.fxRate;
    if (!old) { backfillSeq(y); e.seq = Math.max(0, ...y.payments.map(p => p.seq)) + 1; }
    y.payments = old ? y.payments.map(x => (x.id === id ? e : x)) : [...y.payments, e];
    savedId = e.id;
  });
  if (saved === false) return;
  const oldWidth = $('.meter span')?.style.width;
  ui.stub = null;
  clearRecordHash();
  render();
  settle(savedId, oldWidth);
  const s = summaries().get(ui.year);
  toast(`${id ? 'Payment updated' : 'Payment recorded'}. ${s.remaining > 0.005 ? `${money(s.remaining, Y().baseCurrency)} left to give for ${yearLabelOf(ui.year)}.` : `${yearLabelOf(ui.year)} is fully given.`}`);
}

// The saved stub drops into the stack and the meter moves from its old width, so the draw-down is seen.
function settle(pid, oldWidth) {
  document.getElementById(`p-${pid}`)?.classList.add('settling');
  const bar = $('.meter span');
  if (!bar || !oldWidth || oldWidth === bar.style.width) return;
  const next = bar.style.width;
  bar.style.transition = 'none'; bar.style.width = oldWidth;
  requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.transition = ''; bar.style.width = next; }));
}

function recordPayment() {
  if (!Y()) return;
  if (ui.view !== 'year') { location.hash = 'record'; return; }
  ui.stub = 'new'; render();
  $('#stubForm')?.amount.focus();
}

// ---------- new year ----------
const YEAR_RANGE = { gregorian: [1900, 2200], hijri: [1300, 1650] };
// Next year number for a calendar: last same-calendar year + 1, else today's year in it.
const nextYearIn = cal => {
  const last = [...yearDocsByStart()].reverse().find(d => d.calendar === cal);
  return last ? last.year + 1 : (cal === 'hijri' ? hijriYearOf(today()) : new Date().getFullYear());
};
function nextYearSpec() {
  const calendar = yearDocsByStart().at(-1)?.calendar ?? settings().defaultCalendar ?? 'gregorian';
  const year = nextYearIn(calendar);
  return { calendar, year, label: label(calendar, year) };
}

function openNewYear() {
  const ys = years(), { calendar, year: next, label: nextLabel } = nextYearSpec();
  const prevBase = ys.length ? docs[`year:${ys.at(-1)}`].data.baseCurrency : settings().defaultBaseCurrency;
  const startDefault = calendar === 'hijri' ? muharramFirstIso(next) : `${next}-01-01`;
  const [lo, hi] = YEAR_RANGE[calendar];
  showModal({
    title: 'Start a new Zakat year',
    body: `<form id="newYearForm" novalidate>
      ${formError}
      <div class="form-stack">
        <div class="row2">${select('calendar', 'Year follows', [['gregorian', 'Gregorian year (Jan–Dec)'], ['hijri', 'Hijri year (from 1 Muharram)']], calendar)}
          ${input('year', calendar === 'hijri' ? 'Hijri year' : 'Year', next, `type="number" min="${lo}" max="${hi}" required`)}</div>
        <div class="row2">${input('startDate', 'Year starts', startDefault, 'type="date" required')}
          ${select('baseCurrency', `Currency to report in <button type="button" class="icon-btn" data-action="currencyInfo" aria-label="Where currencies are configured">${ICONS.info}</button>`, currencyOpts(prevBase), prevBase)}</div>
        ${ys.length ? `<label class="check"><input type="checkbox" name="copy" checked> Copy family members and their accounts from ${yearLabelOf(ys.at(-1))}, with balances left blank</label>` : ''}
        ${hint(calendar === 'hijri'
          ? '1 Muharram is prefilled — shift it a day or two if your local moon sighting differs. The Nisab choice carries over from last year; cash, debts and payments start empty.'
          : 'The Nisab choice carries over from last year. Cash, debts and payments start empty.')}</div>
      <div class="pane-actions"><button type="button" class="btn" data-action="closeModal">Cancel</button>
        <button class="btn primary" type="submit">Start ${nextLabel}</button></div>
    </form>`,
  });
  // Switching the calendar re-prefills year number and start date.
  const form = $('#newYearForm');
  form.elements.calendar.addEventListener('change', () => {
    const cal = form.elements.calendar.value, year = nextYearIn(cal), [lo, hi] = YEAR_RANGE[cal];
    form.elements.year.value = year;
    form.elements.year.min = lo;
    form.elements.year.max = hi;
    form.elements.startDate.value = cal === 'hijri' ? muharramFirstIso(year) : `${year}-01-01`;
  });
}

async function createYear(form) {
  const f = Object.fromEntries(new FormData(form));
  const calendar = f.calendar === 'hijri' ? 'hijri' : 'gregorian';
  const year = Number(f.year);
  const [lo, hi] = YEAR_RANGE[calendar];
  if (!Number.isInteger(year) || year < lo || year > hi) throw fieldError(`Enter a ${calendar === 'hijri' ? 'Hijri' : 'Gregorian'} year between ${lo} and ${hi}.`, 'year');
  if (docs[`year:${year}`]) throw fieldError(`${year} already exists.`, 'year');
  let startDate, endDate;
  if (calendar === 'hijri') {
    const def = muharramFirstIso(year);
    startDate = f.startDate || def;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) throw fieldError('Enter the date the year starts.', 'startDate');
    // Keep the user's sighting adjustment (if any) applied to the year end too.
    endDate = addDaysIso(muharramFirstIso(year + 1), daysBetween(def, startDate) - 1);
  } else {
    startDate = `${year}-01-01`; endDate = `${year}-12-31`;
  }
  const prevYear = prevYearOf(year);
  const prev = prevYear && docs[`year:${prevYear}`].data;
  const base = f.baseCurrency;
  const shell = e => ({ id: uuid(), memberId: e.memberId, currency: e.currency, fxMode: e.fxMode, date: '',
    amount: 0, fxRate: null, baseAmount: 0, fxBase: base });
  const copy = f.copy === 'on' && prev;
  const y = {
    year, calendar, startDate, endDate, baseCurrency: base,
    nisab: { standard: prev?.nisab.standard ?? 'gold', grams: prev?.nisab.grams ?? NISAB_GRAMS.gold[0], date: '', mode: 'market', threshold: 0, pricePerGram: null },
    openingCarryOver: null, carryInFx: null,
    members: copy ? structuredClone(prev.members) : [],
    banks: copy ? prev.banks.map(b => ({ ...shell(b), name: b.name, notes: b.notes })) : [],
    cash: [],
    investments: copy ? prev.investments.map(i => ({ ...shell(i), name: i.name, type: i.type, zakatablePct: i.zakatablePct })) : [],
    gold: copy ? prev.gold.map(g => ({ ...shell(g), grams: g.grams, karat: g.karat, rateMode: g.rateMode, notes: g.notes, pricePerGram: null })) : [],
    silver: copy ? prev.silver?.map(g => ({ ...shell(g), grams: g.grams, fineness: g.fineness, rateMode: g.rateMode, notes: g.notes, pricePerGram: null })) ?? [] : [],
    deductions: [], payments: [],
  };
  if (!(await put(`year:${year}`, y))) throw new Error(`${year} was just created in another tab.`);
  closeModal();
  ui.year = year; ui.stub = null; go('year');
  toast(`${label(calendar, year)} started. Set its Nisab and enter balances to see what’s due.`);
}

// ---------- settings ----------
async function saveYearSettings(form) {
  const f = Object.fromEntries(new FormData(form));
  const prevYear = prevYearOf(ui.year);
  const prevBase = prevYear && docs[`year:${prevYear}`].data.baseCurrency;
  if (f.nisabDate && f.nisabDate > today()) throw fieldError('The valuation date can’t be in the future.', 'nisabDate');
  const saved = await updateYear(async y => {
    const baseChanged = f.baseCurrency !== y.baseCurrency;
    if (baseChanged && !(await askConfirm({
      title: `Report ${yearLabelOf(y.year)} in ${f.baseCurrency}?`,
      message: `Entries using market rates are re-priced for their dates. Entries with a rate you typed in are flagged so you can update them.`,
      confirmLabel: `Use ${f.baseCurrency}`, danger: false,
    }))) return false;
    y.baseCurrency = f.baseCurrency;
    if (baseChanged) await rerate(y);

    const n = y.nisab;
    const changed = baseChanged || f.refreshNisab === 'on' || !n.threshold || n.standard !== f.nisabStandard
      || n.grams !== Number(f.nisabGrams) || n.date !== f.nisabDate || n.mode !== f.nisabMode;
    Object.assign(n, { standard: f.nisabStandard, grams: num(f.nisabGrams, 'Nisab weight', { field: 'nisabGrams' }), date: f.nisabDate, mode: f.nisabMode });
    if (f.excess === 'beyond') y.excess = 'beyond'; else delete y.excess;
    if (n.mode === 'manual') {
      n.threshold = num(f.nisabThreshold, 'Nisab threshold', { field: 'nisabThreshold' });
      n.pricePerGram = n.threshold / n.grams;
    } else if (changed) {
      if (!n.date) throw fieldError('Choose the date to value the Nisab on.', 'nisabDate');
      n.pricePerGram = await fetchMetalPerGram(n.standard === 'gold' ? 'xau' : 'xag', y.baseCurrency, n.date);
      n.threshold = n.pricePerGram * n.grams;
    }
    n.fxBase = y.baseCurrency;

    if (!prevYear) {
      const amt = f.amount === '' ? 0 : num(f.amount, 'Carried in', { allowNegative: true, field: 'amount' });
      if (!amt) y.openingCarryOver = null;
      else {
        const rate = await resolveFx(f.currency, y.baseCurrency, f.date, f.fxMode, baseChanged ? '' : f.fxRate);
        y.openingCarryOver = { currency: f.currency, amount: amt, date: f.date, fxRate: rate, fxBase: y.baseCurrency, baseAmount: amt * rate };
      }
    } else if (prevBase !== y.baseCurrency) {
      const rate = await resolveFx(prevBase, y.baseCurrency, yearStart(y), f.fxMode, baseChanged ? '' : f.fxRate);
      y.carryInFx = { from: prevBase, to: y.baseCurrency, fxRate: rate };
    }
  });
  if (saved !== false) toast(`${yearLabelOf(ui.year)} settings saved.`);
}

async function rerate(y) {
  for (const kind of MONEY_KINDS) for (const e of y[kind]) {
    if (e.currency === y.baseCurrency) e.fxRate = 1;
    else if (!e.amount) e.fxRate = null;
    else if (e.fxMode === 'market') e.fxRate = await fetchFx(e.currency, y.baseCurrency, e.date);
    else continue; // typed-in rate: stays flagged until edited
    e.fxBase = y.baseCurrency;
    e.baseAmount = (e.amount || 0) * (e.fxRate ?? 0);
  }
}

async function saveGlobalSettings(form) {
  const f = Object.fromEntries(new FormData(form));
  const code = (f.addCurrency || '').trim().toUpperCase();
  if (code && !Intl.supportedValuesOf('currency').includes(code)) throw fieldError(`${code} isn’t a currency code we recognise.`, 'addCurrency');
  await updateSettings(s => {
    if (code && !s.currencies.includes(code)) s.currencies.push(code);
    s.defaultBaseCurrency = f.defaultBaseCurrency;
    s.defaultCalendar = f.defaultCalendar === 'hijri' ? 'hijri' : 'gregorian';
  });
  toast('Currencies saved.');
}

// ---------- icons ----------
const ic = d => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  gear: ic('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  edit: ic('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>'),
  trash: ic('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
  plus: ic('<path d="M12 5v14M5 12h14"/>'),
  alert: ic('<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.01"/>'),
  info: ic('<circle cx="12" cy="12" r="9"/><path d="M12 8v.01M12 11v5"/>'),
  print: ic('<path d="M7 9V3h10v6M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2"/><path d="M7 14h10v7H7z"/>'),
};
const NAV = [['year', 'This year'], ['family', 'Family & wealth'], ['past', 'Past years']];
const TITLES = { year: 'This year', family: 'Family & wealth', past: 'Past years', settings: 'Settings' };

// ---------- shell ----------
function shell(y, s, sums) {
  const cur = v => (ui.view === v ? ' aria-current="page"' : '');
  return `<header class="topbar"><div class="topbar-in">
      <button class="brand" data-action="view" data-view="year"><svg class="logo" aria-hidden="true"><use href="#logo"/></svg>Zakat Ledger</button>
      <nav class="mainnav" aria-label="Main"><ul>${NAV.map(([k, l]) => `<li><button class="nav-item" data-action="view" data-view="${k}"${cur(k)}>${l}</button></li>`).join('')}</ul></nav>
      <div class="top-right">
        <button class="toplink" aria-label="Settings" data-action="view" data-view="settings"${cur('settings')}>${ICONS.gear}<span>Settings</span></button>
        <label class="year-pick"><span class="sr-only">Zakat year</span>
          <select id="yearSel">${years().map(v => { const d = docs[`year:${v}`].data; return `<option value="${v}" ${v === ui.year ? 'selected' : ''}>${yearLabelOf(v)}${d.calendar === 'hijri' ? ` (from ${fdate(d.startDate)})` : ''}</option>`; }).join('')}<option value="new">Start a new year…</option></select></label>
        <button class="btn top-cta" data-action="recordPayment" aria-keyshortcuts="P">Record payment <kbd aria-hidden="true">P</kbd></button>
      </div>
    </div></header>
    <main class="view view-${ui.view}" id="main" tabindex="-1">${VIEWS[ui.view](y, s, sums)}</main>`;
}

// ---------- This year ----------
function attention(y, s, h) {
  const items = [];
  const go = (view, label) => `<button class="btn sm" data-action="view" data-view="${view}">${label}</button>`;
  if (!y.members.length) items.push(['Add your family members', 'Each person is checked against Nisab on their own.', go('family', 'Add members')]);
  if (!h.nisabSet) items.push(['Set the Nisab threshold', 'Until it’s set, anyone with wealth counts as above Nisab, so amounts are provisional.', go('settings', 'Set Nisab')]);
  if (h.total && h.done < h.total) items.push([`Enter balances: ${h.done} of ${plural(h.total, 'account')} done`, 'People with no balances yet show as “not entered”, not as below Nisab.', '<button class="btn sm" data-action="bulk">Enter balances</button>']);
  if (h.nisabFuture) items.push(['Nisab is valued on a future date', `${fdate(y.nisab.date)} hasn’t happened yet, so today’s price is used. Re-save Settings on that date.`, go('settings', 'Open settings')]);
  const stale = staleEntries(y);
  if (stale.length) items.push([`${plural(stale.length, 'entry', 'entries')} priced for another currency`, `Edit them, or save Settings to re-price everything in ${esc(y.baseCurrency)}.`, go('settings', 'Open settings')]);
  if (Number.isNaN(s.carryIn)) items.push(['Conversion rate needed', `${prevYearOf(y.year)} was in a different currency. Set the rate to bring its balance in.`, go('settings', 'Set rate')]);
  if (h.outside.length) items.push([`${plural(h.outside.length, 'payment')} dated outside ${yearLabelOf(y.year)}`, `They still count toward the ${yearLabelOf(y.year)} pool. Check the dates if that’s not intended.`, '']);
  if (!items.length) return '';
  return `<section class="attention" aria-labelledby="attTitle"><h2 id="attTitle">Needs attention</h2><ul>
    ${items.map(([t, d, a]) => `<li>${ICONS.alert}<div><p class="att-t">${t}</p><p class="att-d">${d}</p></div>${a}</li>`).join('')}</ul></section>`;
}

function summary(y, s, h) {
  const B = y.baseCurrency, n = y.nisab, prev = prevYearOf(y.year);
  const pct = s.payable > 0 ? Math.max(0, Math.min(100, (s.paid / s.payable) * 100)) : (s.paid > 0 ? 100 : 0);
  const prov = h.provisional ? '<span class="tag pencil">Provisional</span>' : '';
  const hasCarry = !!prev || !!y.openingCarryOver;
  const terms = [`<a href="#members" class="term" data-action="toMembers"><b>${money(s.currentDue, B)}</b> this year</a>`];
  if (hasCarry) terms.push(prev ? `<button class="term" data-action="goYear" data-year="${prev}"><b>${money(s.carryIn, B)}</b> ${s.carryIn < 0 ? 'credit from' : 'carried from'} ${yearLabelOf(prev)}</button>` : `<span class="term"><b>${money(s.carryIn, B)}</b> carried in</span>`);
  const sum = `${terms.join(' <span class="op">+</span> ')} <span class="op">−</span> <span class="term"><b>${money(s.paid, B)}</b> given</span>`;
  let figure, note = '';
  if (s.status === 'unknown') { figure = `<span class="fig">—</span> <span class="fig-l">left to give</span>`; note = 'Needs a conversion rate from last year’s currency.'; }
  else if (s.status === 'overpaid') { figure = `<span class="fig">${money(-s.remaining, B)}</span> <span class="fig-l">given beyond what was due</span>`; note = y.excess === 'beyond' ? 'Counted as given beyond Zakat — next year starts fresh.' : `This carries into ${nextYearOf(y.year) ? yearLabelOf(nextYearOf(y.year)) : 'next year'} as credit.`; }
  else figure = `<span class="fig">${money(Math.max(0, s.remaining), B)}</span> <span class="fig-l">left to give</span>`;
  const nisabTxt = h.nisabSet ? `${n.standard === 'gold' ? 'Gold' : 'Silver'} Nisab ${n.grams} g = ${money(n.threshold, B)}${n.date ? ` (valued ${fdate(n.date)})` : ''}` : 'Nisab not set';
  return `<section class="summary" aria-labelledby="leftTitle">
    <p class="yearline">Zakat year ${yearLabelOf(y.year)}${y.calendar === 'hijri' ? ` · ${fdate(y.startDate)} – ${fdate(y.endDate)}` : ''} · ${esc(B)} · <button class="link ${h.nisabSet ? '' : 'warn-link'}" data-action="view" data-view="settings">${nisabTxt}</button></p>
    <h1 id="leftTitle" class="left">${figure} ${prov}</h1>
    ${note ? `<p class="left-note">${note}</p>` : ''}
    <p class="sumline">${sum}</p>
    <div class="meter-wrap">
      <div class="meter" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="Share of ${yearLabelOf(y.year)} Zakat given"><span style="width:${pct.toFixed(1)}%"></span></div>
      <p class="meter-meta"><b>${pct.toFixed(0)}%</b> given · ${money(s.paid, B)} of ${money(s.payable, B)}</p>
    </div>
    ${s.status === 'settled' && y.payments.length ? settledNote(y) : ''}
  </section>`;
}

function settledNote(y) {
  const recips = new Set(y.payments.map(p => p.paidTo.toLowerCase())).size;
  const last = [...y.payments].sort(byDate).at(-1);
  return `<div class="settled"><p><b>${yearLabelOf(y.year)} is fully given.</b> ${plural(y.payments.length, 'payment')} to ${plural(recips, 'recipient')}, the last on ${fdate(last.date)}.</p>
    <button class="btn sm" data-action="print">${ICONS.print}Print summary</button></div>`;
}

function membersTable(y, s, h) {
  const B = y.baseCurrency;
  if (!s.rows.length) return `<div class="empty"><p>No one is included in ${yearLabelOf(y.year)} yet.</p><button class="btn primary" data-action="addMember">Add family member</button></div>`;
  const status = r => {
    const st = h.state(r.member.id);
    if (st === 'empty' || st === 'none') return ['<span class="tag pencil">Balances not entered</span>', '<span class="pencil">—</span>'];
    const note = st === 'partial' ? '<small class="muted">Some balances not entered</small>' : '';
    if (!h.nisabSet) return [`<span class="tag pencil">Nisab not set</span>${note}`, `<span class="pencil">${money(r.due, B)}</span>`];
    if (st === 'partial') return [`<span class="pencil">${r.eligible ? 'Above' : 'Below'} Nisab so far</span>${note}`, `<span class="pencil">${money(r.eligible ? r.due : 0, B)}</span>`];
    return [`${r.eligible ? 'Above Nisab' : '<span class="muted">Below Nisab</span>'}${note}`, r.eligible ? money(r.due, B) : `<span class="muted">${money(0, B)}</span>`];
  };
  const prev = prevYearOf(y.year);
  return `<table class="table members"><caption class="sr-only">Zakat per family member, ${yearLabelOf(y.year)}</caption>
    <thead><tr><th scope="col">Member</th><th scope="col" class="num">Assets</th><th scope="col" class="num">Debts</th><th scope="col" class="num">Net wealth</th><th scope="col">Nisab</th><th scope="col" class="num">Zakat</th></tr></thead><tbody>
    ${s.rows.map(r => { const [st, due] = status(r); return `<tr>
      <th scope="row"><button class="link strong" data-action="goMember" data-id="${r.member.id}">${esc(r.member.name)}</button>${r.member.relationship ? `<small class="muted">${esc(r.member.relationship)}</small>` : ''}</th>
      <td class="num">${money(r.gross, B)}</td><td class="num">${r.deductions ? `−${money(r.deductions, B)}` : '<span class="muted">—</span>'}</td>
      <td class="num">${money(r.net, B)}</td><td class="status">${st}</td><td class="num strong">${due}</td></tr>`; }).join('')}
    </tbody><tfoot>
      <tr><th scope="row" colspan="5">Due this year</th><td class="num">${money(s.currentDue, B)}</td></tr>
      ${prev || y.openingCarryOver ? `<tr><th scope="row" colspan="5">${s.carryIn < 0 ? 'Credit' : 'Carried'} from ${prev ?? 'before tracking'}</th><td class="num">${money(s.carryIn, B)}</td></tr>` : ''}
      <tr class="total"><th scope="row" colspan="5">To give in ${yearLabelOf(y.year)}</th><td class="num">${money(s.payable, B)}</td></tr>
    </tfoot></table>`;
}

function stubItem(y, row) {
  const { p, seq, before, after } = row, B = y.baseCurrency;
  const meta = [fdate(p.date), p.recipientCategory, p.method].filter(Boolean).join(' · ');
  const extra = [p.reference && `Ref. ${p.reference}`, p.notes].filter(Boolean).join(' · ');
  const flags = [];
  if (p.currency !== B) flags.push(`<p class="stub-native">${money(p.amount, p.currency)} at 1 ${esc(p.currency)} = ${fmtRate(p.fxRate)} ${esc(B)}</p>`);
  if (p.fxBase && p.fxBase !== B) flags.push(`<p class="stub-flag">Priced for ${esc(p.fxBase)}. Edit to re-price.</p>`);
  if (p.date && !inYear(y, p.date)) flags.push(`<p class="stub-flag">Dated outside ${yearLabelOf(y.year)}</p>`);
  const no = serial(y, seq);
  return `<li class="stub" id="p-${p.id}">
    <div class="stub-main">
      <p class="stub-no">No. ${no}</p>
      <p class="stub-to">${esc(p.paidTo)}</p>
      <p class="stub-meta">${esc(meta)}</p>
      ${extra ? `<p class="stub-extra">${esc(extra)}</p>` : ''}${flags.join('')}
      <div class="stub-actions">
        <button class="icon-btn" data-action="editPayment" data-id="${p.id}" aria-label="Edit payment ${no}">${ICONS.edit}</button>
        <button class="icon-btn danger" data-action="delPayment" data-id="${p.id}" aria-label="Delete payment ${no}">${ICONS.trash}</button>
      </div>
    </div>
    <dl class="stub-bal">
      <div><dt>Before</dt><dd>${money(before, B)}</dd></div>
      <div><dt>Given</dt><dd>${money(p.baseAmount, B)}</dd></div>
      <div class="after"><dt>After</dt><dd>${money(after, B)}</dd></div>
    </dl>
  </li>`;
}

// Payments matching the filter: text plus an optional date window.
function filteredPayments(y, s) {
  const q = ui.q.trim().toLowerCase();
  const rows = ledger(y, s).reverse();
  const inDate = p => (!ui.from || !p.date || p.date >= ui.from) && (!ui.to || !p.date || p.date <= ui.to);
  const shown = rows.filter(({ p }) => inDate(p) &&
    (!q || [p.paidTo, p.recipientCategory, p.method, p.reference, p.notes, p.date].join(' ').toLowerCase().includes(q)));
  return { rows, shown };
}

function stubsMeta(y, s) {
  const { rows, shown } = filteredPayments(y, s);
  if (!rows.length) return '';
  if (!(ui.q.trim() || ui.from || ui.to)) return `${plural(rows.length, 'payment')} · newest first`;
  const B = y.baseCurrency;
  const total = shown.reduce((t, r) => t + r.p.baseAmount, 0);
  return `${plural(shown.length, 'payment')} · ${money(total, B)} given${shown.length < rows.length ? ` of ${money(rows.reduce((t, r) => t + r.p.baseAmount, 0), B)}` : ''}`;
}

function stubList(y, s) {
  const { rows, shown } = filteredPayments(y, s);
  if (!rows.length) return '<p class="stubs-empty">No payments yet this year. Each one you record appears here with the balance before and after it.</p>';
  if (!shown.length) return '<p class="stubs-empty">No payments match that filter.</p>';
  return `<ol class="stub-list">${shown.map(r => (ui.stub === r.p.id ? `<li>${stubForm(y, s, r)}</li>` : stubItem(y, r))).join('')}</ol>`;
}

function stubs(y, s) {
  return `<aside class="stubs" aria-labelledby="stubsTitle">
    <div class="stubs-head"><h2 id="stubsTitle">Payments</h2><span id="stubsMeta" class="muted">${stubsMeta(y, s)}</span></div>
    ${y.payments.length ? `<div class="filters">
      <input id="paySearch" type="search" list="payees" autocomplete="off" placeholder="Filter by name" value="${esc(ui.q)}" aria-label="Filter payments by name">
      <div class="dates"><input id="payFrom" type="date" value="${esc(ui.from)}" aria-label="Paid from">
        <input id="payTo" type="date" value="${esc(ui.to)}" aria-label="Paid up to"></div>
    </div>` : ''}
    ${ui.stub === 'new' ? stubForm(y, s) : `<div class="stub stub-new"><span>New stub</span><button class="btn" data-action="recordPayment">Record payment</button></div>`}
    <div id="stubList">${stubList(y, s)}</div>
  </aside>`;
}

// Refresh the stack and its count/total after a filter change, keeping focus in the filter inputs.
function updateStubs() {
  const y = Y(); if (!y) return;
  const s = summaries().get(ui.year);
  $('#stubsMeta').innerHTML = stubsMeta(y, s);
  $('#stubList').innerHTML = stubList(y, s);
}

function yearView(y, s) {
  const h = health(y, s);
  return `<div class="print-only print-head"><h1>Zakat summary, ${yearLabelOf(y.year)}</h1><p>Printed ${fdate(today())}</p></div>
    <div class="year-grid">
      <div class="year-main">
        ${summary(y, s, h)}
        ${attention(y, s, h)}
        <section class="members-sec" id="members" aria-labelledby="memTitle">
          <div class="sec-head"><h2 id="memTitle">Family</h2><p class="muted">Each person is checked against Nisab on their own wealth.</p>
            <button class="btn sm ghost noprint" data-action="print">${ICONS.print}Print summary</button></div>
          ${membersTable(y, s, h)}
        </section>
      </div>
      ${stubs(y, s)}
    </div>`;
}

// ---------- Family & wealth ----------
function itemRow(y, kind, e, memberId) {
  const B = y.baseCurrency;
  const stale = e.fxBase && e.fxBase !== B;
  const share = kind === 'deductions' && e.memberIds.length > 1 ? `Split with ${e.memberIds.filter(id => id !== memberId).map(id => memberName(y, id)).join(', ')}` : '';
  const meta = !entered(e) ? '<span class="pencil">Not entered yet</span>'
    : esc([fdate(e.date), e.currency !== B ? `${money(e.amount, e.currency)} at ${fmtRate(e.fxRate)}` : '', share, stale ? 'needs re-pricing' : ''].filter(Boolean).join(' · '));
  const value = contribution(kind, e);
  return `<li class="item${stale ? ' stale' : ''}">
    <div class="item-main"><span class="item-title">${esc(describe(y, kind, e))}</span><span class="item-meta">${meta}</span></div>
    <span class="item-value">${entered(e) ? `${kind === 'deductions' ? '−' : ''}${money(value, B)}` : '<span class="pencil">—</span>'}</span>
    <span class="item-actions">
      <button class="icon-btn" data-action="editEntry" data-kind="${kind}" data-id="${e.id}" aria-label="Edit ${esc(describe(y, kind, e))}">${ICONS.edit}</button>
      <button class="icon-btn danger" data-action="delEntry" data-kind="${kind}" data-id="${e.id}" aria-label="Delete ${esc(describe(y, kind, e))}">${ICONS.trash}</button>
    </span></li>`;
}

function familyView(y, s) {
  const h = health(y, s), B = y.baseCurrency;
  const head = `<div class="page-head"><div><h1>Family &amp; wealth</h1><p class="muted">Each person’s accounts and debts for ${yearLabelOf(y.year)}, shown in ${esc(B)} — the year’s reporting currency, set in Settings. Nisab is checked for each person on their own.</p></div>
    <div class="page-actions">${h.total ? `<button class="btn primary" data-action="bulk">Enter ${yearLabelOf(y.year)} balances <span class="btn-sub">${h.done} of ${h.total} entered</span></button>` : ''}
      <button class="btn" data-action="addMember">${ICONS.plus}Add family member</button></div></div>`;
  if (!y.members.length) return `${head}<div class="empty"><p>No family members yet. Add each person whose wealth you track.</p><button class="btn primary" data-action="addMember">Add family member</button></div>`;
  return `${head}${y.members.map(m => {
    const r = s.rows.find(x => x.member.id === m.id);
    const used = [...ASSET_KINDS, 'deductions'].some(k => y[k].some(e => e.memberId === m.id || e.memberIds?.includes(m.id)));
    const st = r && h.state(m.id);
    const status = !m.active ? '<span class="tag">Not included this year</span>'
      : st === 'empty' || st === 'none' ? '<span class="tag pencil">Balances not entered</span>'
      : !h.nisabSet ? `<span class="tag pencil">Nisab not set</span> <span class="person-due">${money(r.due, B)}</span>`
      : st === 'partial' ? `<span class="tag pencil">${r.eligible ? 'Above' : 'Below'} Nisab so far</span> <span class="person-due pencil">Zakat ${money(r.eligible ? r.due : 0, B)} so far</span>`
      : r.eligible ? `<span class="tag ok">Above Nisab</span> <span class="person-due">Zakat ${money(r.due, B)}</span>` : '<span class="tag">Below Nisab</span> <span class="person-due muted">No Zakat</span>';
    return `<section class="person" id="m-${m.id}" aria-labelledby="mh-${m.id}">
      <header class="person-head">
        <div><h2 id="mh-${m.id}">${esc(m.name)}</h2>${m.relationship ? `<p class="muted">${esc(m.relationship)}</p>` : ''}</div>
        <div class="person-status">${status}</div>
        <div class="person-actions">
          <button class="btn sm ghost" data-action="editMember" data-id="${m.id}">Edit</button>
          ${used ? `<button class="btn sm ghost" data-action="toggleMember" data-id="${m.id}">${m.active ? 'Leave out this year' : 'Include this year'}</button>`
            : `<button class="btn sm ghost danger-text" data-action="delMember" data-id="${m.id}">Delete</button>`}
        </div>
      </header>
      ${(() => {
        const kinds = [...ASSET_KINDS, 'deductions'].map(kind => ({ kind, list: y[kind].filter(e => (kind === 'deductions' ? e.memberIds.includes(m.id) : e.memberId === m.id)) }));
        const filled = kinds.filter(k => k.list.length);
        return `${filled.length ? `<div class="kinds">${filled.map(({ kind, list }) => `<div class="kind"><div class="kind-head"><h3>${KIND[kind].plural}</h3><span class="kind-total">${kind === 'deductions' ? '−' : ''}${money(list.reduce((t, e) => t + contribution(kind, e), 0), B)}</span></div>
            <ul class="items">${list.map(e => itemRow(y, kind, e, m.id)).join('')}</ul></div>`).join('')}</div>` : '<p class="person-none">No accounts or debts yet.</p>'}
          <div class="adds"><span class="muted">Add</span>${kinds.map(({ kind }) => `<button class="btn sm ghost add" data-action="addEntry" data-kind="${kind}" data-member="${m.id}">${ICONS.plus}${KIND[kind].label}</button>`).join('')}</div>`;
      })()}
      ${r ? `<p class="person-sum">Assets ${money(r.gross, B)} − debts ${money(r.deductions, B)} = net wealth <b>${money(r.net, B)}</b></p>` : ''}
    </section>`;
  }).join('')}`;
}

// ---------- Past years ----------
function pastView(y, s, sums) {
  const next = nextYearSpec();
  const rows = [...years()].reverse().map(v => {
    const d = docs[`year:${v}`].data, x = sums.get(v), B = d.baseCurrency, next = nextYearOf(v);
    const end = x.status === 'settled' ? '<span class="tag ok">All given</span>'
      : x.status === 'unknown' ? '<span class="tag pencil">Needs conversion rate</span>'
      : x.status === 'overpaid' ? (d.excess === 'beyond' ? `${money(-x.remaining, B)} given beyond Zakat` : `${money(-x.remaining, B)} credit ${next ? `carried to ${yearLabelOf(next)}` : 'to carry forward'}`)
      : next ? `${money(x.remaining, B)} carried to ${yearLabelOf(next)}` : `${money(x.remaining, B)} left to give`;
    return `<tr${v === ui.year ? ' class="current"' : ''}>
      <th scope="row"><button class="link strong" data-action="goYear" data-year="${v}">${yearLabelOf(v)}</button></th>
      <td>${d.nisab.threshold ? `${d.nisab.standard === 'gold' ? 'Gold' : 'Silver'} ${d.nisab.grams} g<small class="muted">${money(d.nisab.threshold, B)}</small>` : '<span class="tag pencil">Not set</span>'}</td>
      <td class="num">${money(x.currentDue, B)}</td><td class="num">${money(x.carryIn, B)}</td><td class="num">${money(x.paid, B)}</td>
      <td class="num">${plural(d.payments.length, 'payment')}</td><td class="end">${end}</td></tr>`;
  }).join('');
  return `<div class="page-head"><div><h1>Past years</h1><p class="muted">What was due, given and carried each year. Anything not given carries into the next year.</p></div>
      <div class="page-actions"><button class="btn primary" data-action="newYear">${ICONS.plus}Start ${next.label}</button></div></div>
    <div class="panel"><table class="table past"><thead><tr><th scope="col">Year</th><th scope="col">Nisab</th><th scope="col" class="num">Due that year</th><th scope="col" class="num">Carried in</th><th scope="col" class="num">Given</th><th scope="col" class="num">Payments</th><th scope="col">End of year</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

// ---------- Settings ----------
function settingsView(y) {
  const n = y.nisab, prevYear = prevYearOf(y.year), B = y.baseCurrency;
  const prevBase = prevYear && docs[`year:${prevYear}`].data.baseCurrency;
  const oc = y.openingCarryOver ?? { currency: B, date: yearStart(y), fxMode: 'market' };
  const cin = y.carryInFx?.from === prevBase && y.carryInFx?.to === B ? y.carryInFx : { fxMode: 'market' };
  const s = settings(), sum = summaries().get(y.year);
  const next = nextYearOf(y.year);
  return `<div class="page-head"><div><h1>Settings</h1><p class="muted">Nisab, currencies and your data.</p></div></div>
  <form id="yearSettingsForm" class="panel form-panel" novalidate>
    <h2>${yearLabelOf(y.year)}: Nisab and currency</h2>
    ${formError}
    <div class="grid3">
      ${select('baseCurrency', 'Currency to report in', currencyOpts(B), B)}
      ${select('nisabStandard', 'Nisab standard', [['gold', 'Gold'], ['silver', 'Silver']], n.standard)}
      <label class="field"><span>Weight (grams)</span><input name="nisabGrams" type="number" min="0" step="any" required value="${esc(n.grams)}" list="nisabGrams"></label>
      <datalist id="nisabGrams">${opts(NISAB_GRAMS[n.standard])}</datalist>
    </div>
    ${hint('Each person whose net wealth reaches this threshold gives 2.5% of it. Common weights: gold 87.48 g or 85 g, silver 612.36 g or 595 g.')}
    <div class="grid3">
      ${input('nisabDate', 'Valued on', n.date, `type="date" max="${today()}"`)}
      ${select('nisabMode', 'Price', [['market', 'Market price that day'], ['manual', 'I’ll enter the threshold']], n.mode)}
      <label class="field" data-manual-threshold ${n.mode === 'market' ? 'hidden' : ''}><span>Threshold (${esc(B)})</span><input name="nisabThreshold" type="number" min="0" step="any" value="${esc(n.threshold ? Math.round(n.threshold * 100) / 100 : '')}"></label>
    </div>
    ${n.threshold ? `<p class="readout">Threshold <b>${money(n.threshold, B)}</b>${n.pricePerGram ? ` · ${money(n.pricePerGram, B)} per gram` : ''}</p>` : '<p class="readout warn-text">No threshold yet. Save with a date to fetch the price.</p>'}
    ${n.mode === 'market' && n.threshold ? '<label class="check"><input type="checkbox" name="refreshNisab"> Fetch the market price again when saving</label>' : ''}
    ${sum.status === 'overpaid' ? `<h3>You gave ${money(-sum.remaining, B)} more than due</h3>
      ${select('excess', 'The extra counts as', [['credit', `Credit carried into ${next ? yearLabelOf(next) : 'next year'}`], ['beyond', 'Given beyond Zakat — next year starts fresh']], y.excess ?? 'credit')}` : ''}
    ${!prevYear
      ? `<h3>Carried in from before you started tracking</h3>${hint('Anything still owed from earlier years. Use a negative amount for credit (given in advance).')}
        <div class="grid3">
          <label class="field"><span>Amount</span><input name="amount" type="number" step="any" value="${esc(oc.amount ?? '')}" placeholder="0"></label>
          ${select('currency', 'Currency', currencyOpts(oc.currency), oc.currency, 'data-clears-fx')}
          ${input('date', 'Date', oc.date, 'type="date" data-clears-fx')}
        </div>${fxBlock(B, oc)}`
      : prevBase !== B
        ? `<h3>Bringing in ${yearLabelOf(prevYear)}’s balance</h3>${hint(`${yearLabelOf(prevYear)} was reported in ${esc(prevBase)}. Its end-of-year balance is converted into ${esc(B)}.`)}${fxBlock(B, cin, prevBase)}`
        : hint(`What’s left from ${yearLabelOf(prevYear)} carries in automatically.`)}
    <div class="pane-actions"><button class="btn primary" type="submit">Save ${yearLabelOf(y.year)} settings</button></div>
  </form>

  <form id="globalSettingsForm" class="panel form-panel" novalidate>
    <h2>Currencies and years</h2>
    ${formError}
    ${hint(`To change what ${yearLabelOf(ui.year)} reports in, use “Currency to report in” at the top of this page. The default below only prefills new years.`)}
    <div class="grid3">${select('defaultBaseCurrency', 'Default currency for new years', s.currencies, s.defaultBaseCurrency)}
      ${select('defaultCalendar', 'New years follow', [['gregorian', 'Gregorian years (Jan–Dec)'], ['hijri', 'Hijri years (from 1 Muharram)']], s.defaultCalendar ?? 'gregorian')}
      ${input('addCurrency', 'Add a currency (3-letter code)', '', 'maxlength="3" placeholder="USD, AED, SAR…" autocomplete="off"')}</div>
    <ul class="chips" aria-label="Currencies you use">${s.currencies.map(c => `<li class="chip">${esc(c)} <button type="button" class="chip-x" data-action="removeCurrency" data-code="${esc(c)}" aria-label="Remove ${esc(c)}">${X}</button></li>`).join('')}</ul>
    <div class="pane-actions"><button class="btn primary" type="submit">Save currencies</button></div>
  </form>

  <section class="panel form-panel">
    <h2>Your data</h2>
    <p class="muted">Everything is stored in <code>zakat.db</code> on this computer. Copy that file to back it up.</p>
    <div class="row-actions"><button class="btn" data-action="backup">Download backup (JSON)</button>
      <button class="btn" data-action="exportCsv">Export ${yearLabelOf(y.year)} as CSV</button>
      <span class="spacer"></span>
      <button class="btn danger-text" data-action="deleteYear">Delete ${yearLabelOf(y.year)}…</button></div>
  </section>`;
}

const VIEWS = { year: yearView, family: familyView, past: pastView, settings: settingsView };

// ---------- other screens ----------
const onboarding = () => `<main class="onboarding" id="main" tabindex="-1">
  <header class="ob-hero">
    <svg class="logo logo-lg" aria-hidden="true"><use href="#logo"/></svg>
    <h1>Zakat Ledger</h1>
    <p class="lead">A private ledger for family Zakat. Each person is assessed on their own wealth and Nisab — and the family gives from one shared pool, year after year.</p>
    <button class="btn primary lg" data-action="newYear">Start your first year</button>
    <p class="hint">Takes a minute: a year, a currency, a Nisab standard. You can change everything later.</p>
  </header>

  <section class="ob-steps" aria-labelledby="obStepsTitle">
    <h2 id="obStepsTitle">How it works</h2>
    <ol>
      <li><span class="ob-num" aria-hidden="true">1</span>
        <h3>Start the year</h3>
        <p>Choose the year, the currency to report in, and the Nisab standard — gold or silver, valued at market price on a date you pick.</p></li>
      <li><span class="ob-num" aria-hidden="true">2</span>
        <h3>Record each person’s wealth</h3>
        <p>Bank accounts, cash, investments, gold and silver, in any currency, minus debts. Every person is checked against Nisab on their own — one person’s shortfall never cancels another’s dues.</p></li>
      <li><span class="ob-num" aria-hidden="true">3</span>
        <h3>Give from one pool</h3>
        <p>What everyone owes adds into one family amount. Log each payment as you make it and watch what’s left fall; anything unpaid carries into next year.</p></li>
    </ol>
  </section>

  <section class="ob-facts" aria-labelledby="obFactsTitle">
    <h2 id="obFactsTitle">What you can rely on</h2>
    <ul>
      <li><h3>Every figure is traceable</h3><p>Any amount owed can be traced back to the entries, rates and Nisab behind it.</p></li>
      <li><h3>Any currency</h3><p>Market exchange, gold and silver rates are fetched for the entry’s date and saved with it, so history never shifts.</p></li>
      <li><h3>Year after year</h3><p>Members and accounts carry over; unpaid Zakat carries forward. Past years stay readable, exportable to CSV and printable.</p></li>
      <li><h3>Private by construction</h3><p>Everything stays on this computer — no accounts, no cloud, no sync. The only outbound traffic is anonymous rate lookups.</p></li>
    </ul>
  </section>
</main>`;
const loadErrorView = e => `<main class="center-state" id="main" tabindex="-1">
    <h1>Can’t reach your ledger</h1>
    <p>The app couldn’t load your data from the local server. Check it’s running (<code>npm start</code> in the app folder), then try again.</p>
    <p class="hint">${esc(friendly(e))}</p>
    <button class="btn primary" data-action="retry">Try again</button></main>`;

function render() {
  if (ui.loadError) { $('#app').innerHTML = loadErrorView(ui.loadError); return; }
  const y = Y(), sums = y ? summaries() : null;
  document.title = y ? `${TITLES[ui.view]} · Zakat Ledger ${yearLabelOf(y.year)}` : 'Zakat Ledger';
  $('#app').innerHTML = y ? shell(y, sums.get(ui.year), sums) : onboarding();
  fillDatalists();
  document.querySelectorAll('#app form').forEach(syncForm);
  if (ui.focus) { document.getElementById(ui.focus)?.scrollIntoView({ block: 'start' }); ui.focus = null; }
}

// ---------- export ----------
function download(name, text, type) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const csvCell = c => {
  if (typeof c === 'number') return Number.isFinite(c) ? String(Math.round(c * 100) / 100) : '';
  let v = String(c ?? '');
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`; // neutralise spreadsheet formulas
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
};

function itemsFor(y, memberId) {
  return [...ASSET_KINDS, 'deductions'].flatMap(kind => y[kind]
    .filter(e => (kind === 'deductions' ? e.memberIds.includes(memberId) : e.memberId === memberId))
    .map(e => ({ kind, e, desc: describe(y, kind, e), value: contribution(kind, e) })));
}

function exportCsv() {
  const y = Y(), s = summaries().get(y.year), B = y.baseCurrency;
  const status = s.status === 'settled' ? 'All given' : s.status === 'overpaid' ? (y.excess === 'beyond' ? 'Beyond Zakat' : 'Credit') : s.status === 'unknown' ? 'Needs conversion rate' : 'Left to give';
  const rows = [
    ['Zakat year', y.year], ['Currency', B],
    ['Nisab', `${y.nisab.standard} ${y.nisab.grams}g`, y.nisab.threshold, y.nisab.date, y.nisab.mode],
    ['Due this year', s.currentDue], ['Carried in', s.carryIn], ['To give', s.payable],
    ['Given', s.paid], ['Balance', s.remaining, status], [],
    ['Member', 'Relationship', 'Bank', 'Cash', 'Investments (counted)', 'Gold', 'Silver', 'Debts', 'Net wealth', 'Nisab', 'Zakat'],
    ...s.rows.map(r => [r.member.name, r.member.relationship, r.banks, r.cash, r.investments, r.gold, r.silver, r.deductions, r.net, r.eligible ? 'Above' : 'Below', r.due]),
    [],
    ['Member', 'Category', 'Description', 'Date', 'Currency', 'Amount', 'Exchange rate', `In ${B}`, 'Counted'],
    ...y.members.flatMap(m => itemsFor(y, m.id).map(({ kind, e, desc, value }) =>
      [m.name, KIND[kind].label, desc, e.date, e.currency, e.amount, e.fxRate, e.baseAmount, kind === 'deductions' ? -value : value])),
    [],
    ['No.', 'Date', 'Paid to', 'Category', 'Method', 'Reference', 'Notes', 'Currency', 'Amount', 'Exchange rate', `In ${B}`, 'Balance after'],
    ...ledger(y, s).map(({ p, seq, after }) => [serial(y, seq), p.date, p.paidTo, p.recipientCategory, p.method, p.reference, p.notes, p.currency, p.amount, p.fxRate, p.baseAmount, after]),
  ];
  download(`zakat-${y.year}.csv`, rows.map(r => r.map(csvCell).join(',')).join('\r\n'), 'text/csv');
  toast('CSV downloaded.');
}

// ---------- deletes with undo ----------
function remainingIf(y) { return summaries(y).get(y.year).remaining; }
async function deleteWithUndo({ title, message, apply, done }) {
  if (!(await askConfirm({ title, message }))) return;
  const before = structuredClone(Y());
  await updateYear(apply);
  toast(done, { undo: () => updateYear(y => { for (const k of Object.keys(y)) delete y[k]; Object.assign(y, structuredClone(before)); }) });
}
const balanceShift = (y, after) => {
  const B = y.baseCurrency, now = summaries().get(y.year).remaining;
  return Math.abs(now - after) < 0.005 ? '' : ` Left to give goes from ${money(Math.max(0, now), B)} to ${money(Math.max(0, after), B)}.`;
};

// ---------- events ----------
function friendly(e) {
  if (e instanceof TypeError && /fetch|network|load/i.test(e.message)) return 'Can’t reach the local server. Check it’s running, then try again.';
  return e?.message || 'Something went wrong.';
}
async function run(fn, arg, form, el) {
  try {
    if (form) form.querySelector('[data-form-error]')?.setAttribute('hidden', '');
    await fn(arg, el);
  } catch (e) {
    console.error(e);
    if (form?.isConnected) showFormError(form, e, friendly(e));
    else toast(friendly(e), { kind: 'err' });
  }
}

const ACTIONS = {
  view: d => go(d.view),
  goYear: d => { ui.year = Number(d.year); go('year'); window.scrollTo(0, 0); },
  toMembers: () => $('#members')?.scrollIntoView({ block: 'start' }),
  goMember: d => { ui.focus = `m-${d.id}`; go('family'); },
  retry: load,
  newYear: openNewYear,
  closeDrawer, closeModal,
  recordPayment,
  cancelStub: () => { ui.stub = null; clearRecordHash(); render(); },
  editPayment: d => { ui.stub = d.id; render(); $('#stubForm')?.amount.focus(); },
  delPayment: async d => {
    const y = Y(), p = y.payments.find(x => x.id === d.id), row = ledger(y, summaries().get(y.year)).find(r => r.p.id === d.id);
    const after = summaries().get(y.year).remaining + p.baseAmount;
    await deleteWithUndo({
      title: `Delete payment No. ${serial(y, row.seq)}?`,
      message: `${esc(p.paidTo)}, ${money(p.baseAmount, y.baseCurrency)} on ${fdate(p.date)}.${balanceShift(y, after)}`,
      apply: y => { y.payments = y.payments.filter(x => x.id !== d.id); },
      done: 'Payment deleted.',
    });
  },
  addMember: () => openMember(),
  editMember: d => openMember(d.id),
  toggleMember: async d => {
    let name;
    await updateYear(y => { const m = y.members.find(x => x.id === d.id); m.active = !m.active; name = m.name; });
    toast(`${name} is ${Y().members.find(x => x.id === d.id).active ? 'included in' : 'left out of'} ${ui.year}.`);
  },
  delMember: async d => {
    const y = Y();
    await deleteWithUndo({
      title: `Delete ${esc(memberName(y, d.id))}?`, message: `Removes them from ${y.year}. Other years are untouched.`,
      apply: y => { y.members = y.members.filter(m => m.id !== d.id); }, done: 'Member deleted.',
    });
  },
  bulk: openBulk,
  addEntry: d => openEntry(d.kind, null, d.member),
  editEntry: d => openEntry(d.kind, d.id),
  delEntry: async d => {
    const y = Y(), e = y[d.kind].find(x => x.id === d.id);
    const without = structuredClone(y); without[d.kind] = without[d.kind].filter(x => x.id !== d.id);
    await deleteWithUndo({
      title: `Delete this ${KIND[d.kind].label.toLowerCase()}?`,
      message: `${esc(describe(y, d.kind, e))}${entered(e) ? `, ${money(e.baseAmount, y.baseCurrency)}` : ''}.${balanceShift(y, remainingIf(without))}`,
      apply: y => { y[d.kind] = y[d.kind].filter(x => x.id !== d.id); }, done: `${KIND[d.kind].label} deleted.`,
    });
  },
  fetchRates: fetchRatesIntoForm,
  exportCsv,
  print: () => window.print(),
  backup: () => { download(`zakat-backup-${today()}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), docs }, null, 2), 'application/json'); toast('Backup downloaded.'); },
  currencyInfo: () => showModal({
    title: 'Where currencies come from',
    body: `<p>The currencies in this list are the ones you have added in <b>Settings → Currencies and years</b> — add any 3-letter code there (USD, AED, SAR…) and choose the default for new years.</p>
      <p>${years().length
        ? `This field is prefilled with <b>${esc(docs['year:' + years().at(-1)].data.baseCurrency)}</b>, your latest year’s currency. Choosing a different one only affects the new year; the previous year’s balance converts on carry-over.`
        : `This field is prefilled with your Settings default, <b>${esc(settings().defaultBaseCurrency)}</b>.`}</p>
      <div class="pane-actions"><button class="btn primary" data-action="closeModal">Close</button></div>`,
  }),
  removeCurrency: async d => {
    if (d.code === settings().defaultBaseCurrency) throw new Error('That’s the default currency for new years. Change the default first.');
    await updateSettings(s => { s.currencies = s.currencies.filter(c => c !== d.code); });
  },
  deleteYear: async () => {
    if (!(await askConfirm({
      title: `Delete ${yearLabelOf(ui.year)}?`,
      message: `This permanently deletes every ${yearLabelOf(ui.year)} account, debt, payment and setting. It can’t be undone. Later years’ carried amounts will recalculate.`,
      confirmLabel: `Delete ${yearLabelOf(ui.year)}`, requireText: String(ui.year),
    }))) return;
    const r = await fetch(`/api/docs/year:${ui.year}`, { method: 'DELETE' });
    if (!r.ok) throw new Error('Delete failed.');
    ui.year = null;
    await load();
    toast('Year deleted.');
  },
};

const FORMS = { entryForm: submitEntry, memberForm: submitMember, newYearForm: createYear, stubForm: submitStub,
  bulkForm: submitBulk, yearSettingsForm: saveYearSettings, globalSettingsForm: saveGlobalSettings };

document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-action]');
  if (!el || el.disabled) return;
  if (el.tagName === 'A') return;
  ev.preventDefault();
  const busy = el.tagName === 'BUTTON' ? el : null;
  if (busy) busy.disabled = true;
  run(ACTIONS[el.dataset.action], el.dataset, null, el).finally(() => { if (busy?.isConnected) busy.disabled = false; });
});

document.addEventListener('submit', ev => {
  const form = ev.target, handler = FORMS[form.id];
  if (!handler) return; // dialog-method forms (confirm) close natively
  ev.preventDefault();
  const btn = form.querySelector('button[type="submit"]');
  if (btn) { btn.disabled = true; btn.dataset.label = btn.textContent; btn.textContent = 'Saving…'; }
  run(() => handler(form), null, form).finally(() => {
    if (btn?.isConnected) { btn.disabled = false; btn.textContent = btn.dataset.label; }
  });
});

document.addEventListener('change', ev => {
  const t = ev.target, f = t.form;
  if (t.id === 'yearSel') {
    if (t.value === 'new') { t.value = ui.year; openNewYear(); return; }
    ui.year = Number(t.value); ui.stub = null; render(); return;
  }
  if (t.id === 'payFrom' || t.id === 'payTo') { ui[t.id === 'payFrom' ? 'from' : 'to'] = t.value; updateStubs(); return; }
  if (!f) return;
  if (t.hasAttribute('data-clears-fx') && f.fxMode?.value === 'market') f.fxRate.value = '';
  if ((t.hasAttribute('data-clears-price') || /^(currency|date)$/.test(t.name)) && f.rateMode?.value === 'market') f.pricePerGram.value = '';
  if (t.name === 'nisabStandard') {
    f.nisabGrams.value = NISAB_GRAMS[t.value][0];
    $('#nisabGrams').innerHTML = opts(NISAB_GRAMS[t.value]);
  }
  if (t.name === 'nisabMode') f.querySelector('[data-manual-threshold]').hidden = t.value === 'market';
  syncForm(f);
  if (f.id === 'stubForm' && /^(currency|date|fxMode)$/.test(t.name)) autoRate(f);
});

document.addEventListener('input', ev => {
  const t = ev.target;
  if (t.id === 'paySearch') { ui.q = t.value; updateStubs(); return; }
  if (t.id === 'payFrom' || t.id === 'payTo') { ui[t.id === 'payFrom' ? 'from' : 'to'] = t.value; updateStubs(); return; }
  if (t.form?.id === 'stubForm') stubPreview(t.form);
  if (t.getAttribute('aria-invalid')) t.removeAttribute('aria-invalid');
});

document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && ev.target.closest?.('#stubForm')) { ev.preventDefault(); ACTIONS.cancelStub(); return; }
  if (ev.key.toLowerCase() !== 'p' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.target.closest('input, select, [contenteditable]') || document.querySelector('dialog[open]')) return;
  if (!Y() || ui.stub === 'new') return;
  ev.preventDefault();
  recordPayment();
});

window.addEventListener('hashchange', () => {
  const prev = ui.view;
  route(); render();
  if (ui.stub === 'new') $('#stubForm')?.amount.focus();
  else if (prev !== ui.view && !ui.focus) { window.scrollTo(0, 0); $('#main')?.focus({ preventScroll: true }); }
});

run(load);
