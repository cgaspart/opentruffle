---

name: kalshi-markets
description: Look up Kalshi prediction markets, prices and the user's positions on kalshi.com with the local browser (profile "kalshi"). Trades only after explicit confirmation.
---

# Kalshi markets

Use the browser tools with `profile: "kalshi"` on every call. Public market pages work without
signing in; the user's balance, positions and orders need their Kalshi sign-in, which stays in
that profile on the box.

## Before you start

- Kalshi prices are in cents per contract and equal the market's implied probability
  (a "Yes" at 34¢ ≈ 34%). Report both the price and what it means.
- Buying or selling contracts spends money. Never place, change or cancel an order unless the
  user confirmed the market, side (Yes/No), number of contracts and limit price in this
  conversation.

## Finding a market

1. `browser_open({"url": "https://kalshi.com/markets", "profile": "kalshi"})`, or search:
   `https://kalshi.com/search?query=<words>` (URL-encode the words).
2. `browser_snapshot` and pick the market whose title matches the question. Markets have
   several strikes or outcomes; list them with their Yes and No prices and the close date.
3. For history, the market page's chart can be shown to the user with `browser_screenshot`.

## Signing in and permission (positions, balance, orders)

1. If `browser_open` says the user has not allowed browsing kalshi.com with this profile, ask
   them to allow it in Settings → Browser, then retry.
2. If the page shows "Log in", send the user the Markdown sign-in link from the `browser_open`
   result and wait for them to finish (Kalshi may ask for a code by email or SMS; they enter it
   in the sign-in window). Never type a password or code yourself.
3. Portfolio: `https://kalshi.com/portfolio` lists positions with quantity, average price,
   current value and P&L, plus cash balance. Summarise; cite numbers exactly.

## Placing an order (only when asked and confirmed)

1. On the market page choose Yes or No, enter the contracts and the limit price in the order
   panel (`browser_type`), and click "Review". Snapshot the review: cost, maximum payout, fees.
2. Report it and ask for confirmation. After the user confirms, click the final submit button;
   the permission gate may also ask the user to approve that click.
3. Snapshot the confirmation and report whether the order filled or rests on the book.

## When things go wrong

- Region or eligibility notices: report them; do not try to get around them.
- Stale refs: snapshot again and retry. Banners covering the page: close them first.
