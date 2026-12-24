# Iris Market matchmaker

An optional helper for deliveries and rides. It connects people who need one with couriers and drivers who are free. Anyone can run one. Nobody has to use one.

It only suggests. The customer and the provider each say yes or no. If both say yes, they are introduced. Then they make a normal order and pay each other with the usual protected payment.

This is a first version. The apps have no special screens for it yet.

## What each person sees

People use **Private matching** in the app settings, or the command line.

1. **Asking.** The customer shares one line with the matchmaker as a request. The provider shares one line as an offer. The provider also needs a public courier or driver listing with service areas.
2. **The suggestion.** Both see the line the other person shared, with two buttons: **Agree to introduction** and **Decline**. The matchmaker also sends each a short message. The customer reads, for example, "Closest free courier, about 2 km away. Asks 8 EUR." The provider reads "Pickup is about 2 km away. The trip is about 3 km. They offer up to 12 EUR."
3. **No, or no answer.** After a no, or ten minutes without two answers, the next suitable provider is asked. Nobody is asked twice about the same request. Anyone who said yes hears that the match did not go ahead.
4. **Two times yes.** They get a private chat where neither sees the other's profile. If the provider chose to share it, the customer also gets their public listing to order from. Otherwise the provider sends it in the chat.
5. **The order.** The customer orders from the listing, and gives the exact addresses there. The matchmaker has no part in this.
6. **Nobody suitable.** The customer is told once, with the reason. The search goes on until the request ends or is withdrawn.

## The line to share

Only these forms are matched. The market shows the line word for word to the other person, so free text is refused. That keeps names and addresses out. Someone who writes anything else gets one message that explains the form.

```text
Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to 12 EUR
Ride from ud9wr3 to ud9wq8, 2026-12-24 22:00 to 2026-12-25 01:00 UTC
Courier near ud9wr3, 2026-12-24 09:00 to 20:00 UTC, share my listing
Driver near ud9wr3, 2026-12-24 09:00 to 20:00 UTC
Courier and driver near ud9wr3, 2026-12-24 09:00 to 20:00 UTC
```

- Places are area codes (geohashes) of 5 or 6 characters. Six is about one kilometre across. More exact codes are refused.
- The price is optional.
- A request can span up to 24 hours. Times are in UTC.
- `share my listing` lets the matchmaker show the provider's public listing to the customer after both agree. This tells the customer who the provider is.
- Couriers who stop working withdraw their line. That is how a provider says they are busy.

`iris-market-matcher area 60.1699 24.9384` prints the area code of a place. It works offline.

From the command line, a person asks like this:

```sh
iris-market command <profile> - <<'JSON'
{"type":"private_match","action":{"op":"enable","enabled":true}}
JSON
iris-market command <profile> - <<'JSON'
{"type":"private_match","action":{"op":"share","helper":"npub1...","side":"request",
 "summary":"Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to 12 EUR"}}
JSON
```

A provider uses `"side":"offer"`. To answer, use `{"op":"vote","proposal":"...","accept":true}`.

## Running one

Make a new key and a new profile folder, and use them for nothing else. Keep the key in secure credential storage and pass it as `IRIS_MARKET_SECRET_KEY`.

```sh
cargo build --release -p iris-market-matcher --locked
iris-market-matcher setup ./matchmaker            # prints the npub to give to people
iris-market-matcher run ./matchmaker              # dry run: shows the plan and exits
iris-market-matcher run ./matchmaker --send --watch
```

- `setup` publishes the record that lets people write to this profile privately, and turns matching on. `--server wss://...` chooses the message servers of a new profile. If the first try fails, run it again without `--server`.
- `run` without `--send` suggests nothing and saves no matches. It still connects, receives messages and reads public listings.
- `--watch` keeps running. It prints one line of JSON whenever something changes.
- `--answer-minutes` sets how long people have to answer. The default is 10.
- `iris-market-matcher plan input.json` tests the matching rules with your own data, without a profile or network. The format is `Input` in [`src/engine.rs`](./src/engine.rs).

You can stop and start it at any time. It saves every decision before acting, in `matchmaker.json` in the profile folder. If that file is damaged it stops, so that nobody is asked twice.

## How it chooses

First the firm rules. Both places are inside the provider's service areas. The provider offers this kind of trip. The time fits. They have no other job or open question that overlaps. Neither was asked about this match before.

Then it compares distance to the pickup, price, rating, how close they are in the public follow graph, and how many suggestions they got in the last day. It looks at everyone together, so as many people as possible get someone. When providers are few, whoever waited longest goes first.

Only ratings from people in the public follow graph count. Titles and descriptions are never read, so a listing cannot talk its way to the top.

## What it can and cannot see

The matchmaker can see:

- who asked it for help, and the line they shared;
- the public listings, ratings and connections of those providers;
- who said yes or no, and whom it introduced;
- any message someone sends it. It does not read or print these, but they are stored in its profile.

It cannot see the private chat after an introduction, the order, the exact addresses or the payment. It never holds money and never places an order. It writes only to people who shared a line with it and have not withdrawn it.

What it prints has no names, keys, places or shared text. `matchmaker.json` holds provider keys, times and answers, so keep the folder private. The message servers see only encrypted messages, but they can see that this profile looks up a provider's public page.

A price and an area can hint at which public listing belongs to a provider, even before they agree.

## Limits

- The market keeps at most 128 shared lines and 128 suggestions for one helper. Suggestions that were declined count until their request or offer ends. `mailbox_full` in the output means no more fit.
- A profile can write to at most 256 different people in its lifetime.
- One person can have three open requests at a time.
- Times are cautious. A request for "14:00 to 18:00" blocks that whole time for the provider once they are asked, and stays blocked if they are introduced, even if no order follows.
- Distances are straight lines between area centres. The place itself can be just outside a service area. The provider can still decline the order.
- Prices in different currencies are not compared.
- If the matchmaker is off when both people agree, and stays off for twice the answer time, that match is closed. They hear that it did not go ahead.
- Withdrawing and sharing a new line during a question counts as not answering it.
- A question that was closed stays visible in the app until it ends. A late yes gets a message that the match did not go ahead.
- One plan covers up to 2,000 requests and 2,000 providers.
- It charges no fee.

## Tests

```sh
cargo test -p iris-market-matcher --locked
```

The tests use new keys and a message server on this machine. They never use a public one. One test plans 1,000 requests with 1,000 providers; add `-- --nocapture` to see the time.

This is a development prototype. Licensed under MIT.
