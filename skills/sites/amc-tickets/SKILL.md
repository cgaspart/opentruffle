---

name: amc-tickets
description: Find showtimes and buy movie tickets on amctheatres.com with the local browser, using the user's signed-in AMC account (profile "amc").
---

# AMC tickets

Use the browser tools with `profile: "amc"` for every call, so the user's AMC Stubs sign-in,
saved theatre and payment methods are reused. Cookies stay on the box.

## Before you start

- Ask for (or recall from memory) the movie, the theatre or area, the date, the rough time,
  the number of tickets and any seat preference. Check memory for a preferred theatre and
  format (IMAX, Dolby, standard) before asking.
- Buying tickets spends money. Never complete a purchase the user has not confirmed in this
  conversation with the final price.

## Signing in

1. `browser_open({"url": "https://www.amctheatres.com", "profile": "amc"})`.
2. `browser_snapshot({"profile": "amc"})` and look for the account menu. If it offers
   "Sign In" rather than the user's name, the profile is not signed in: give the user the
   sign-in link from the `browser_open` result (`login_url`) and ask them to sign in there,
   then wait for them to say they are done and take a new snapshot.
   Never type a password yourself.

## Finding a showtime

1. Open the movie's page, or search for it from the site's search box
   (`browser_type` into the search field with `submit: true`).
2. `browser_snapshot` after every navigation. Refs (`e12`) are only valid for the snapshot
   they came from; take a new one after each click that changes the page.
3. Pick the theatre and date controls by their visible labels, then read the showtimes from
   the snapshot. Summarise the options (time, format, theatre) for the user if more than one
   fits; do not guess.

## Seats and checkout

1. Click the chosen showtime, choose the ticket count and the seats the user wants
   (`browser_screenshot` helps the user see the seat map).
2. Continue to checkout and stop on the review page. Report the total, fees, seats and
   payment method shown there.
3. Only after the user confirms, click the final purchase button. Clicks are writes, so the
   permission gate may ask the user to approve that click: that is expected.
4. Snapshot the confirmation page and report the confirmation number; offer to add the
   showing to the calendar.

## When things go wrong

- "Ref … is from a document that is no longer loaded": take a new snapshot and retry.
- A click "covered by" another element: a cookie or promo banner is in the way; close it
  (snapshot, click its close or accept button) and retry.
- Sold out or the time is gone: say so and offer the nearest alternatives.
