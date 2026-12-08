# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One person: the owner, who works out and pays Zakat for their whole family. Nobody else opens the app. They use it on a desktop computer, not only at the yearly Zakat date: they come back often during the year to record each payment as they make it and to check how much is still left to pay.

## Product Purpose

Family Zakat, worked out year by year. For each family member it records assets (bank accounts, cash, investments, gold) and deductions (debts) in any currency, checks that member against Nisab on their own, and adds what everyone owes into one family pool. Payments are recorded against that pool, and anything unpaid carries into the next year. Success means the owner always knows, with confidence, what the family owes this year, what has been paid, and what is left, without going back to the spreadsheet.

## Positioning

A private, local ledger built around how this family actually handles Zakat: each person is assessed separately, but the family pays from one shared pool, with carry-over from year to year. General Zakat calculators work out one person's figure once. This app keeps a running record across members, currencies and years.

## Operating Context

- Single user at a desktop browser, at `http://127.0.0.1:3000` on their own machine.
- Yearly setup: create the year, choose its calendar (Gregorian or Hijri), base currency and Nisab standard, enter or import members' balances.
- Through the year: log each payment (recipient, category, method, amount, currency) as it is made, then check the remaining balance.
- The family's existing spreadsheet (`Zakat.xlsx`) is the source the app replaced; its years are already imported into `zakat.db`.
- Outputs: CSV export and a printable summary.

## Capabilities and Constraints

Fixed rules (confirmed by the owner; never change these):
- **Nisab is checked per person.** A member below Nisab owes nothing, and their wealth or debts never offset another member's.
- **One shared payment pool.** All members' Zakat adds into one family amount payable; payments draw it down; any unpaid balance carries into the next year. A year that ends overpaid chooses (in Settings, default credit) whether the extra carries into the next year as credit or counts as given beyond Zakat, starting the next year fresh.
- **Years follow a calendar the owner chooses: Gregorian (Jan–Dec) or Hijri.** Each year records its own window (`startDate`/`endDate`). Hijri years default to 1 Muharram, computed with the tabular Islamic calendar, and the start date is editable at creation because local moon sighting can differ by a day or two. Years order and chain carry-over by their start dates, never by their year numbers (a Hijri year runs ~354 days and drifts ~11 days earlier each Gregorian year). The owner's preference for new years is a setting; each year can differ.
- **Local data only.** Everything lives in `zakat.db` (SQLite) on this computer. No cloud, no accounts, no sync.

Current capabilities:
- Zakat rate 2.5% on net zakatable wealth (gross assets minus the member's share of deductions, floored at zero).
- Gregorian or Hijri years: Hijri years prefill 1 Muharram (tabular calendar, no dependency) with an editable start date for moon sighting; payments are checked against the year's window; year labels show "AH" and the Gregorian window.
- Nisab standard per year: gold (87.48 g or 85 g) or silver (612.36 g or 595 g), valued on a chosen date.
- Asset kinds: banks, cash, investments (with a zakatable percentage), gold (by karat and weight), silver (by fineness and weight, fully zakatable).
- Deductions can be split equally across several members.
- Any entry currency, converted to the year's base currency; the rate is saved with each entry. Rates are market (free fawazahmed0 currency-api, with ECB/Frankfurter and Binance PAXG fallbacks covering earlier dates) or entered manually when a date has no data.
- Members can be made inactive. History across years, CSV export, print summary.

Technical constraints: plain HTML/CSS/JS ES modules served by `server.js`, Node 22.13+ built-in `node:sqlite`, no npm dependencies. Calculation engine in `public/calc.js` with tests in `calc.test.js`. Hijri conversion in `public/hijri.js` (tabular Islamic calendar) with tests in `hijri.test.js`.

## Brand Commitments

Name: **Zakat Ledger** (README heading reads "Family Zakat"). No other committed brand assets.

## Evidence on Hand

- Real family data in `zakat.db` and dated backups (`zakat-backup-*.db`). This is private; never copy real names or figures into mockups, docs or anything shared. Use sample data instead.
- Source spreadsheet `~/Downloads/Zakat.xlsx`.
- No testimonials, users beyond the owner, or published claims. Don't invent any.

## Product Principles

1. **Every figure must be correct and traceable.** Any amount owed can be traced back to the entries, rates and Nisab behind it.
2. **Logging a payment is the frequent path.** It should be fast to reach from anywhere, with the remaining balance in view.
3. **Respect the fiqh choices already made.** The fixed rules above are decisions, not defaults to "improve".
4. **Private by construction.** Nothing leaves the machine except rate lookups.
