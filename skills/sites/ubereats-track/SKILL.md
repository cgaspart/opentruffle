---

name: ubereats-track
description: Check the status and arrival time of the user's current Uber Eats order with the local browser (profile "ubereats"); read-only, no ordering.
---

# Uber Eats order tracking

Use the browser tools with `profile: "ubereats"` for every call so the user's Uber sign-in
is reused. This skill only reads: it never changes, cancels or places an order.

## Steps

1. `browser_open({"url": "https://www.ubereats.com/orders", "profile": "ubereats"})`.
2. `browser_snapshot({"profile": "ubereats"})`.
   - If the page asks the user to sign in, give them the sign-in link from the
     `browser_open` result (`login_url`), wait until they say they are done, then open the
     orders page again. Never type a password or a one-time code yourself.
3. In the snapshot, find the most recent order. An active order shows its progress (for
   example being prepared, picked up, on the way) and an estimated arrival time; a past
   order shows as delivered.
4. If the active order links to a tracking page, click it and snapshot again for the
   courier's progress and the latest arrival estimate.
5. Answer briefly: restaurant, status, estimated arrival (convert to the user's time zone
   if the page shows another), and anything unusual (delay, item unavailable).

## Following up

- If the user wants to be told when the food is close, offer a reminder or a short schedule
  that re-checks every few minutes until the order is delivered, then notifies them.
- If there is no active order, say so and mention the most recent delivered one.

## When things go wrong

- Refs fail after the page updates: take a new snapshot.
- The page keeps loading or shows an error: try `browser_screenshot` to see what the user
  would see, and report it.
