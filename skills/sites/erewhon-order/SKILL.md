---

name: erewhon-order
description: Build and place a grocery order from Erewhon's online store with the local browser and the user's signed-in account (profile "erewhon"), confirming the cart and total before checkout.
---

# Erewhon order

Use the browser tools with `profile: "erewhon"` for every call so the user's sign-in,
delivery address and saved payment method are reused. Cookies stay on the box.

## Before you start

- Work out the list: what the user asked for now, plus usual items from memory if they said
  "the usual" (search memory for past Erewhon orders and preferences such as brands, sizes,
  dietary needs).
- Placing an order spends money. Never check out without the user's confirmation of the
  final cart and total in this conversation.

## Signing in

1. `browser_open({"url": "https://www.erewhon.com", "profile": "erewhon"})`.
2. `browser_snapshot({"profile": "erewhon"})`. If the page offers "Sign in" / "Log in"
   instead of the user's account, give the user the sign-in link from the `browser_open`
   result (`login_url`) and ask them to sign in; continue when they say they are done.
   Never type a password yourself.
3. Check the store or delivery address shown on the page matches what the user expects.

## Building the cart

For each item:

1. Search with the site's search field: `browser_type` with `submit: true`.
2. `browser_snapshot` and pick the product whose name and size match. If several match,
   prefer the one the user ordered before; otherwise ask, listing the options with prices.
3. Click its add-to-cart control, adjust the quantity, then snapshot again to confirm the
   cart count changed.
4. Note unavailable items instead of substituting silently.

Refs are valid only for the snapshot they came from: take a new snapshot after every
action that changes the page.

## Checkout

1. Open the cart and snapshot it. Report every line (name, size, quantity, price), the
   delivery or pickup slot, fees, tip and total, and anything unavailable.
2. Ask the user to confirm. Adjust the cart if they ask.
3. After confirmation, choose the slot they want and click the final place-order button.
   Clicks are writes, so the permission gate may ask the user to approve that click.
4. Snapshot the confirmation page and report the order number and delivery window.
   Save the order to memory so "the usual" works next time.

## When things go wrong

- A click "covered by" an element: close the banner or dialog in the way and retry.
- Out-of-date refs: snapshot again.
- The page asks for verification (a code by text or email): ask the user to finish it in the
  sign-in window (`login_url`), then continue.
