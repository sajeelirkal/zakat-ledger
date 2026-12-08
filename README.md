# Zakat Ledger

A private, local-first web app for annual family Zakat: record each family member's assets and debts in any currency, check each person against Nisab on their own, add what everyone owes into one family payment pool, and carry anything unpaid into the next year.

Built to replace a family spreadsheet. General Zakat calculators work out one person's figure once; Zakat Ledger keeps a running record across members, currencies and years, with every payment logged as it's made.

## How it works

- **Per-member assessment.** Each family member's zakatable wealth (banks, cash, investments, gold, silver) minus their share of the family's debts. 2.5% on net zakatable wealth.
- **Nisab is checked per person.** A member below Nisab owes nothing, and their wealth or debts never offset another member's. Gold (87.48 g or 85 g) or silver (612.36 g or 595 g) standard, valued at the market price on a date you choose.
- **One shared payment pool.** All members' Zakat adds into one family amount payable. Payments draw it down; any unpaid balance carries into the next year.
- **Gregorian or Hijri years.** Track years Jan–Dec, or follow the Hijri calendar: a new Hijri year prefills 1 Muharram (tabular Islamic calendar, ~354-day years) and you can shift the start date a day or two for local moon sighting. Years chain carry-over by their actual windows, and each year shows as `1448 AH` with its Gregorian dates.
- **Any currency.** Entries can be in any currency, converted at the market rate for the entry's date; the rate is saved with each entry so history never shifts. Market FX, gold and silver rates come from free public APIs, with a manual-rate option when a date has no data.

Through the year you come back to log each payment (recipient, category, method) and see how much is still left to give. Members and their accounts carry over between years. Everything is exportable to CSV and a printable summary.

## Getting started

Requires [Node.js](https://nodejs.org) **22.13+** (uses the built-in `node:sqlite`). No `npm install` — the app has zero npm dependencies.

```bash
npm start        # http://127.0.0.1:3000
npm test         # calculation and rate-engine checks
```

Optional environment variables:

| Variable   | Default                    | Purpose                          |
| ---------- | -------------------------- | -------------------------------- |
| `PORT`     | `3000`                     | HTTP port                        |
| `ZAKAT_DB` | `./zakat.db`               | SQLite database file to use      |

Your data lives in `zakat.db` (SQLite, WAL mode). Back it up by copying the file; the app also writes dated `zakat-backup-*.db` snapshots. Both are git-ignored — never commit them.

## Privacy and security

- **Single-user and local only.** The server binds to `127.0.0.1` and rejects any other `Host` header (DNS-rebinding guard). There are no accounts and no sync.
- **Your data never leaves the machine.** The only outbound requests are anonymous rate lookups. A Content-Security-Policy restricts the page to its own scripts and those APIs, and forbids framing.
- **No supply chain.** Zero npm dependencies; the server is plain `node:http` + `node:sqlite`. Fonts are bundled.
- Parameterized SQL throughout, path-traversal-safe static serving, request body size caps, and revision-checked writes (stale edits are rejected, not silently overwritten).

## Tech stack

- **Server:** Node.js built-ins only — `node:http`, `node:sqlite`, no framework.
- **Client:** plain HTML/CSS/ES modules, no build step, no client framework.
- **Calculation engine:** pure functions in [`public/calc.js`](public/calc.js), tested in [`calc.test.js`](calc.test.js) with `node --test`.
- **Hijri calendar:** tabular Islamic↔Gregorian conversion in [`public/hijri.js`](public/hijri.js) — no dependency, tested in [`hijri.test.js`](hijri.test.js). Computed dates are editable defaults, since moon sighting differs from the tabular calendar by about a day.
- **Rates:** [`public/rates.js`](public/rates.js) — fawazahmed0 currency-api (primary), ECB/Frankfurter and Binance PAXG (fallbacks for earlier dates), manual entry as last resort.
- **Typeface:** [Public Sans](https://publicsans.org), bundled as woff2.
- **Design:** a "counterfoil" system — payments render as cheque-book stubs that draw the year down. Documented in [DESIGN.md](DESIGN.md); product rules in [PRODUCT.md](PRODUCT.md).

```
server.js          # HTTP server, static files, JSON API (docs store)
public/
  index.html       # shell, logo symbol, dialogs
  app.js           # views, forms, state
  calc.js          # pure Zakat calculation engine
  hijri.js         # tabular Hijri <-> Gregorian conversion
  rates.js         # market FX / gold / silver rates
  style.css        # counterfoil design system
calc.test.js       # engine tests
rates.test.js      # rate-engine tests
```

## Contributing

Issues and pull requests welcome. The fiqh choices in [PRODUCT.md](PRODUCT.md) (per-person Nisab, one shared pool, Gregorian years) are deliberate decisions, not defaults to "improve" — proposals that change them won't be accepted.

## License

[MIT](LICENSE)

## Disclaimer

Zakat Ledger is a personal record-keeping tool, not religious guidance. The Nisab standards, rates and rules it implements are configurable and documented, but please verify your obligations with a qualified scholar. It is not financial or tax advice.
