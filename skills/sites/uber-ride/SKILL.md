---

name: uber-ride
description: Check Uber ride prices and ETAs, request a ride and track it on m.uber.com with the local browser (profile "uber"). Requests a ride only after explicit confirmation.
---

# Uber rides

Use the browser tools with `profile: "uber"` on every call. Uber's rider web app
(`m.uber.com`) needs the user's Uber sign-in, which stays in that profile on the box. For Uber
Eats orders use the `ubereats-track` skill instead.

## Before you start

- Ask for (or recall from memory) the pickup and the destination. "Home" and "work" may be
  saved places in memory or in the user's Uber account. Ask about the ride type (UberX,
  Comfort, XL) and the time only when it matters.
- Requesting a ride charges the user. Never request, change or cancel a ride the user has not
  confirmed in this conversation with the pickup, destination, ride type and the fare shown.

## Signing in and permission

1. `browser_open({"url": "https://m.uber.com/looking", "profile": "uber"})`.
2. If the result says the user has not allowed browsing uber.com with this profile, ask them to
   allow it in Settings → Browser, then retry.
3. `browser_snapshot({"profile": "uber"})`. A sign-in screen means the profile is not signed
   in: send the user the Markdown sign-in link from the `browser_open` result and wait for them
   to finish (Uber sends a code by SMS that they enter in the sign-in window). Never type a
   password or code yourself.

## Prices and ETAs

1. Fill "Pickup location" and "Dropoff location" with `browser_type`, then pick the matching
   suggestion with `browser_click` (snapshot after typing: suggestions appear as options).
2. Snapshot the ride options: product, fare (or range), pickup ETA and arrival time. Report
   them; mention surge pricing when the page shows it.

## Requesting a ride (only when asked and confirmed)

1. Select the confirmed ride type and check the payment method shown.
2. After the user confirms, click "Request"; the permission gate may also ask the user to
   approve that click. Snapshot and report the driver, car, plate and pickup ETA.
3. Tracking: snapshot `https://m.uber.com/` again when asked; the trip status, driver
   position text and arrival time are on the page. A `browser_screenshot` shows the map.

## Cancelling

Cancelling can cost a fee after the free window. Report the fee the page shows and cancel only
after the user confirms.

## When things go wrong

- Location not found: try a more specific address or a nearby landmark, and confirm it.
- The web app asks to use the phone app: report it; do not try other sites.
- Stale refs: snapshot again and retry.
