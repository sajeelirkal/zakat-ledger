// Pure Zakat calculation engine. All amounts are in the year's base currency
// (each entry's `baseAmount` is snapshotted at save time).

const ZAKAT_RATE = 0.025;
export const TROY_OUNCE_GRAMS = 31.1034768;
export const NISAB_GRAMS = { gold: [87.48, 85], silver: [612.36, 595] };
export const ASSET_KINDS = ['banks', 'cash', 'investments', 'gold', 'silver'];
export const MONEY_KINDS = [...ASSET_KINDS, 'deductions', 'payments'];

const sum = (xs, f) => (xs || []).reduce((s, x) => s + (Number(f(x)) || 0), 0);

// Contribution of one entry to a member's totals (zakatable share / split share).
export function contribution(kind, e) {
  if (kind === 'investments') return e.baseAmount * (e.zakatablePct ?? 100) / 100;
  if (kind === 'deductions') return e.baseAmount / e.memberIds.length;
  return e.baseAmount;
}

export const goldPricePerGram = (spot24kPerGram, karat) => spot24kPerGram * karat / 24;
export const silverPricePerGram = (spotFinePerGram, fineness) => spotFinePerGram * fineness / 1000;

// Stage A: individual member calculation (active members only).
export function memberRows(y) {
  const threshold = Number(y.nisab?.threshold) || 0;
  return y.members.filter(m => m.active).map(m => {
    const totals = {};
    for (const k of ASSET_KINDS) totals[k] = sum(y[k]?.filter(e => e.memberId === m.id), e => contribution(k, e));
    const deductions = sum(y.deductions?.filter(d => d.memberIds.includes(m.id)), d => contribution('deductions', d));
    const gross = ASSET_KINDS.reduce((s, k) => s + totals[k], 0);
    const net = Math.max(0, gross - deductions);
    // A member below Nisab owes 0 and never offsets another member.
    const eligible = net > 0 && net >= threshold;
    return { member: m, ...totals, gross, deductions, net, eligible, due: eligible ? ZAKAT_RATE * net : 0 };
  });
}

// Stage B: family pool for one year given its carry-over in.
function yearSummary(y, carryIn) {
  const rows = memberRows(y);
  const currentDue = sum(rows, r => r.due);
  const payable = currentDue + carryIn;
  const paid = sum(y.payments, p => p.baseAmount);
  const remaining = payable - paid;
  const status = Number.isNaN(remaining) ? 'unknown'
    : Math.abs(remaining) < 0.005 ? 'settled' : remaining > 0 ? 'due' : 'overpaid';
  return { year: y.year, rows, netWealth: sum(rows, r => r.net), currentDue, carryIn, payable, paid, remaining, status };
}

// Chains carry-over across all tracked years. Returns Map(year -> summary).
// Years are ordered by their start date (Hijri and Gregorian year numbers are not
// comparable), so carry-over follows the actual year windows.
// carryIn = previous tracked year's closing balance (converted when base currencies differ),
// else the manual opening carry-over for the first tracked year. NaN = conversion rate missing.
const sortKey = y => y.startDate ?? `${y.year}-01-01`;
export function allSummaries(yearDocs) {
  const out = new Map();
  let prev = null;
  for (const y of [...yearDocs].sort((a, b) => sortKey(a).localeCompare(sortKey(b)) || a.year - b.year)) {
    let carryIn;
    if (!prev) carryIn = Number(y.openingCarryOver?.baseAmount) || 0;
    else {
      // The closing year decides what leaves it: credit (default) or given beyond Zakat (start fresh).
      const closing = prev.doc.excess === 'beyond' ? Math.max(0, prev.sum.remaining) : prev.sum.remaining;
      if (prev.doc.baseCurrency === y.baseCurrency) carryIn = closing;
      else if (closing === 0) carryIn = 0;
      else {
        const fx = y.carryInFx;
        const ok = fx && fx.from === prev.doc.baseCurrency && fx.to === y.baseCurrency && fx.fxRate > 0;
        carryIn = ok ? closing * fx.fxRate : NaN;
      }
    }
    const s = yearSummary(y, carryIn);
    out.set(y.year, s);
    prev = { doc: y, sum: s };
  }
  return out;
}

// Entries whose snapshotted rate was computed for a different base currency.
export function staleEntries(y) {
  const list = MONEY_KINDS.flatMap(k => (y[k] || []).map(e => ({ kind: k, e })));
  if (y.openingCarryOver) list.push({ kind: 'openingCarryOver', e: y.openingCarryOver });
  if (y.nisab?.threshold) list.push({ kind: 'nisab', e: y.nisab });
  return list.filter(({ e }) => e.fxBase && e.fxBase !== y.baseCurrency);
}
