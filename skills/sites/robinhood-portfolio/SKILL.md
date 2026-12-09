---

name: robinhood-portfolio
description: Read the user's Robinhood portfolio, positions, recent orders and watchlists on robinhood.com with the local browser (profile "robinhood"). Read-only by default; trades only on explicit confirmation.
---

# Robinhood portfolio

Robinhood has no public API for personal accounts, so this goes through the local browser with
`profile: "robinhood"` on every call. The user's sign-in (and its two-factor approval) stays in
that profile on the box.

## Before you start

- Most requests are questions ("how is my portfolio doing", "what did I buy last week"). Read,
  summarise and stop. Do not navigate to order or transfer screens unless the user asked for a
  trade or a transfer.
- Trading or moving money is a destructive write. Never place, cancel or change an order, and
  never start a transfer, unless the user confirmed the exact symbol, side, quantity, order
  type and price in this conversation. Market data on the page can be delayed: say so.
- For quotes alone, prefer a market-data app (Alpha Vantage) if one is connected: no sign-in
  needed.

## Signing in and permission

1. `browser_open({"url": "https://robinhood.com/account", "profile": "robinhood"})`.
2. If the result says the user has not allowed browsing robinhood.com with this profile, ask
   them to allow it in Settings → Browser (or tick "Let the assistant browse robinhood.com"
   when they finish signing in), then try again. Do not work around it with another profile.
3. `browser_snapshot({"profile": "robinhood"})`. A "Log In" form means the profile is not
   signed in: send the user the Markdown sign-in link from the `browser_open` result and wait
   until they say they are done. Robinhood asks for a device approval or code; the user
   completes it in the sign-in window. Never type a password or code yourself.

## Reading the portfolio

1. Account overview: `https://robinhood.com/account` shows total value, buying power and the
   day's change. Snapshot and report them with the time shown on the page.
2. Positions: the home page (`https://robinhood.com/`) lists stocks, ETFs, options and crypto
   with quantity, price and return. Use `browser_snapshot`; scroll by clicking "Show more" if
   the list is cut.
3. Orders and history: `https://robinhood.com/account/history` lists recent orders, dividends
   and transfers. Filter by the user's question (dates, symbol) and summarise; cite amounts
   exactly as shown.
4. Watchlists sit in the sidebar of the home page ("Lists").

## Placing an order (only when asked and confirmed)

1. Open `https://robinhood.com/stocks/<SYMBOL>`, read the price and the order panel.
2. Fill the order form (order type, shares or dollars, limit price) with `browser_type` and
   `browser_select`, then click "Review Order" and snapshot the review.
3. Report the review exactly (estimated cost, fees, order type) and ask for confirmation.
4. Only after the user confirms, click the submit button. The permission gate may also ask the
   user to approve that click; that is expected. Snapshot the confirmation and report the order status.

## When things go wrong

- A security check or "verify it's you" page: the user must complete it in the sign-in window.
- Stale refs ("no longer loaded"): take a new snapshot and retry.
- Market closed: orders queue for the next session; say so before submitting.
