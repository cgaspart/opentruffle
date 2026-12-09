---

name: booking-search
description: Search and compare stays, check the user's upcoming reservations and book a room on booking.com with the local browser (profile "booking"). Books only after explicit confirmation.
---

# Booking.com stays

Use the browser tools with `profile: "booking"` on every call. Searching works signed out;
the user's reservations, Genius prices and saved payment cards need their Booking.com sign-in,
which stays in that profile on the box.

## Before you start

- Ask for (or recall from memory) the destination, check-in and check-out dates, the number of
  adults, children (with ages) and rooms, the budget per night, and must-haves (free
  cancellation, breakfast, rating, area). Check memory for loyalty preferences or past stays.
- Booking a room commits the user's money or card. Never complete a reservation the user has
  not confirmed in this conversation with the property, dates, room, total price and the
  cancellation policy.

## Searching

1. Build the search URL directly (fewer clicks, fewer stale refs):
   `https://www.booking.com/searchresults.html?ss=<destination>&checkin=YYYY-MM-DD&checkout=YYYY-MM-DD&group_adults=2&no_rooms=1&group_children=0`
   and `browser_open` it.
2. Close the cookie or sign-in banner if one covers the page (snapshot, click its close or
   accept button).
3. `browser_snapshot` and read name, review score, location, price for the stay (with taxes
   when shown) and free-cancellation labels. Use the filters on the page for the user's
   must-haves rather than filtering by eye.
4. Compare three to five options in a short table; link each property's page.

## Signing in and permission

1. If `browser_open` says the user has not allowed browsing booking.com with this profile, ask
   them to allow it in Settings → Browser, then retry.
2. If a page asks the user to sign in, send them the Markdown sign-in link from the
   `browser_open` result and wait until they are done. Never type a password yourself.
3. Upcoming trips: `https://secure.booking.com/mytrips.html` lists reservations with dates,
   confirmation numbers and cancellation deadlines.

## Booking (only when asked and confirmed)

1. Open the property, choose the room and quantity, click "I'll reserve", and fill the guest
   details the page asks for (name and email are usually prefilled when signed in).
2. Stop on the final step. Report the total, the payment timing (now or at the property) and
   the cancellation policy, and ask for confirmation.
3. After the user confirms, click "Complete booking"; the permission gate may also ask the user
   to approve that click. Snapshot the confirmation and report the confirmation number and PIN;
   offer to add the stay to the calendar.

## When things go wrong

- Prices change between the list and the property page: always report the price from the
  last page you read.
- "Sold out" or no availability: widen the dates or area only with the user's agreement.
