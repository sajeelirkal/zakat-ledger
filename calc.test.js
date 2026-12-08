import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memberRows, allSummaries, goldPricePerGram, staleEntries } from './public/calc.js';

const m = (id, active = true) => ({ id, name: id, relationship: '', active });
const money = (memberId, baseAmount, extra = {}) => ({ id: Math.random() + '', memberId, baseAmount, fxBase: 'GBP', ...extra });
const year = (y, over = {}) => ({
  year: y, baseCurrency: 'GBP', nisab: { threshold: 5000, fxBase: 'GBP' },
  members: [m('a'), m('b')], banks: [], cash: [], investments: [], gold: [], deductions: [], payments: [], ...over,
});
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('below-Nisab member owes 0 and does not offset others', () => {
  const rows = memberRows(year(2025, { banks: [money('a', 10000), money('b', 3000)] }));
  assert.equal(rows[0].eligible, true); close(rows[0].due, 250);
  assert.equal(rows[1].eligible, false); assert.equal(rows[1].due, 0);
});

test('investment zakatable %, shared deduction split, net floors at 0, inactive excluded', () => {
  const y = year(2025, {
    members: [m('a'), m('b'), m('c', false)],
    investments: [money('a', 20000, { zakatablePct: 50 })],
    cash: [money('b', 1000), money('c', 99999)],
    deductions: [{ id: 'd', memberIds: ['a', 'b'], baseAmount: 4000, fxBase: 'GBP' }],
  });
  const [a, b] = memberRows(y);
  close(a.investments, 10000); close(a.deductions, 2000); close(a.net, 8000); close(a.due, 200);
  assert.equal(b.net, 0); assert.equal(b.due, 0);
  assert.equal(memberRows(y).length, 2);
});

test('carry-over chain: arrears add, credit subtracts, opening balance for first year', () => {
  const s = allSummaries([
    year(2026, { banks: [money('a', 10000)], payments: [{ baseAmount: 500 }] }),          // due 250
    year(2025, { banks: [money('a', 20000)], payments: [{ baseAmount: 300 }],            // due 500
      openingCarryOver: { baseAmount: 100 } }),
    year(2027, { banks: [money('a', 8000)], payments: [{ baseAmount: 200 }] }),           // due 200
  ]);
  const y25 = s.get(2025), y26 = s.get(2026), y27 = s.get(2027);
  close(y25.carryIn, 100); close(y25.payable, 600); close(y25.remaining, 300); assert.equal(y25.status, 'due');
  close(y26.carryIn, 300); close(y26.payable, 550); close(y26.remaining, 50);
  close(y27.carryIn, 50); close(y27.remaining, 50);
  const credit = allSummaries([year(2025, { banks: [money('a', 10000)], payments: [{ baseAmount: 400 }] }),
    year(2026, { banks: [money('a', 10000)], payments: [{ baseAmount: 100 }] })]);
  assert.equal(credit.get(2025).status, 'overpaid'); close(credit.get(2026).carryIn, -150);
  assert.equal(credit.get(2026).status, 'settled');
});

test('carry-in converts when base currencies differ, NaN when rate missing', () => {
  const y25 = year(2025, { banks: [money('a', 10000)] }); // GBP, remaining 250
  const y26 = year(2026, { baseCurrency: 'INR', nisab: { threshold: 1e9 } });
  assert.ok(Number.isNaN(allSummaries([y25, y26]).get(2026).carryIn));
  y26.carryInFx = { from: 'GBP', to: 'INR', fxRate: 110 };
  close(allSummaries([y25, y26]).get(2026).carryIn, 27500);
});

test('gold purity and stale-rate detection', () => {
  close(goldPricePerGram(100, 22), 100 * 22 / 24);
  const y = year(2025, { baseCurrency: 'INR', banks: [money('a', 1)] });
  assert.equal(staleEntries(y).length, 2); // bank entry + nisab still in GBP
});

test('years chain by start date, so a Hijri year after a Gregorian year carries over correctly', () => {
  // Numeric sort would order 1448 before 2025 and break the chain; start dates must win.
  const g = year(2025, { startDate: '2025-01-01', endDate: '2025-12-31', banks: [money('a', 10000)] }); // remaining 250
  const h = year(1448, {
    calendar: 'hijri', startDate: '2026-06-17', endDate: '2027-06-05',
    nisab: { threshold: 5000, fxBase: 'GBP' }, members: [m('a')],
  });
  const s = allSummaries([h, g]); // passed out of order on purpose
  close(s.get(2025).remaining, 250);
  close(s.get(1448).carryIn, 250); // chains from the Gregorian year before it
  const back = allSummaries([g, h]);
  close(back.get(1448).carryIn, 250);
});

test('silver holdings count fully toward net wealth and due', () => {
  const rows = memberRows(year(2025, {
    members: [m('a')],
    silver: [{ id: 's1', memberId: 'a', baseAmount: 8000, fxBase: 'GBP' }],
    banks: [money('a', 2000)],
  }));
  close(rows[0].silver, 8000);
  close(rows[0].gross, 10000); close(rows[0].net, 10000); close(rows[0].due, 250);
  assert.equal(rows[0].eligible, true);
});

test('excess given: closing year chooses credit (default) or beyond-Zakat', () => {
  const over = year(2025, { banks: [money('a', 10000)], payments: [{ baseAmount: 400 }] }); // 250 due, 400 given → −150
  const y26 = year(2026, { banks: [money('a', 10000)], payments: [{ baseAmount: 100 }] });
  close(allSummaries([over, y26]).get(2026).carryIn, -150);            // default: credit carries
  over.excess = 'beyond';
  close(allSummaries([over, y26]).get(2026).carryIn, 0);               // start fresh
  close(allSummaries([over, y26]).get(2026).payable, 250);             // owes only its own dues
  // currency change with a floored zero closing: 0, not NaN
  const inr = year(2026, { baseCurrency: 'INR', nisab: { threshold: 1e9 } });
  close(allSummaries([over, inr]).get(2026).carryIn, 0);
});
