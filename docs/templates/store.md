# Store (`store`)

A server's own shop. Staff build a catalog in Discord (name, price, stock, description, picture), post it as a shop
panel, and each purchase opens an order ticket. There the buyer sees the server's own payment instructions, pays
outside Discord, and a staff member confirms the payment by hand. Then the bot delivers: a key from the seller's own
stock list (shown to the buyer alone, by a button), a role, or staff deliver by hand in the ticket. Only a delivered
order can leave a review, so reviews can't be faked by members. Refunds, chargebacks, order history and a staff log
keep a record of all of it.

Module id `store`, catalog `order: 63` (after tickets at 60; [seams.md](seams.md) has every module's), `needs: ["tickets"]` (an order is a ticket of the
`order` type, opened through core v2's event bus), command group `store`, tables `store_…`, customIds `store:…`,
forms `store-…`. Read with [README.md](README.md) (the format), [tickets.md](tickets.md) (the seam, its 5.9),
[templates/README.md](../../templates/README.md), [templates/lib/core/README.md](../../templates/lib/core/README.md)
and `src/runtime/bot-sdk.d.ts`. Tier 3: the smallest excellent version. The two small things it needed from tickets
(`rating: false` on a type, `side` on `tickets:update`) are in tickets.md now (5.15).

Catalog summary (one line, for the builder's tool description):

> A shop from a staff-built catalog (name, price text, stock, picture), orders as tickets with the server's own
> payment instructions, payment confirmed by staff in one click, delivery of the seller's own keys (a private button),
> roles or by hand, reviews only after delivered orders, refunds and chargeback blocks, order history and a staff log.

---

## 1. Who it's for

**What people build.** From production (2026-10-28, 1,721 published bots, one-line summaries; summaries are user
text, counted by keywords):

- **109 bots include a store** (6.3% of all); 48 are mainly one. 58 run on their own Discord app (53%, against 40%
  overall): sellers want their shop's own name and face ("… Store", "… Shop", "Purchasing Management").
- **Half are used by people other than their owner** (54 of 109 in 7 days). Stores that also run tickets do best: 33
  of 53 (62%) are used by others.
- **The two most-used store bots are account generators** (100 and 89 other people a week): "claim accounts with
  codes", "distributes stored Fortnite and email accounts". Five such bots carry 201 of the 619 "other people" counted
  across all store bots (32%). The template excludes them on purpose (section 12). Without them, 49 of 104 (47%) are
  used by others.
- **What the summaries ask for:** order or purchase tickets 62%, a product list or panel 48%, payment info (Pix,
  PayPal, crypto, bank) 30%, key, licence or code delivery 24%, stock 15%, vouches and reviews 12–14%, roles on
  purchase 14%, sales records 11%, AI answers to buyers' questions 11%, order status 7%, coupons 5%, restock alerts
  2%, refunds 1%.
- **What they sell.** Roblox items, game passes and Robux (22 bots, 20%), script or licence keys (15, many of them
  game exploits), Minecraft ranks, mods and hosting, design and other services, food orders (real and roleplay), and
  middleman services for trades (3). Payments named: Pix (10, Brazil), crypto (6), PayPal, Mercado Pago.
- **Alongside:** tickets (53), economy (31), giveaways (15), moderation (13), games (13), verification (12), welcome
  (9). 23 run in more than one server.
- **Small shops.** The median store's biggest server has 9 members; 15 have 100 or more, 5 have 500 or more. The
  typical user is one seller with a few helpers, so it must work with no setup beyond adding products, and still
  hold up for a 1,000-member shop.

**The jobs it does for a server.**
1. Shows what's for sale, with prices, pictures and what's left.
2. Takes an order into a private place where the buyer and staff talk, and tells the buyer exactly how to pay.
3. Lets staff confirm a payment in one click, then delivers what's automatic (keys, roles) at once.
4. Builds trust: reviews that only real buyers can leave, shown on the shop.
5. Keeps the books: every order's status and story, each buyer's history, refunds and chargebacks, sales totals, and
   who on the staff did what.

**Who touches it.**
- **The owner** describes the shop to camel-builder (products, payment methods, words, language), tests it, publishes.
- **Staff with Manage Server** keep the catalog, keys, payment methods and terms (`/store catalog`).
- **Order staff** (tickets' staff for the `order` type: the owner, General's staff roles, the Order team or Ticket
  staff) confirm payments, deliver, refund and look things up (`/store orders`).
- **Members** browse, buy, pay, get their keys, and leave reviews (`/store purchases`).

## 2. What's out there

Ideas from the most-used shop, ticket and vouch bots, their docs and their users' complaints (no names, text or looks
copied), and from Discord's own features and rules.

**Shop bots come in two kinds.**
- **Manual payment, ticket-based** (what most Discord sellers use): a panel with a button or a category per product
  line; Buy opens a private ticket; the bot or staff post payment methods (a PayPal link, a crypto address, a Pix
  key); the buyer pays and posts a screenshot; staff confirm with a "confirm and deliver" button; the bot sends the
  next unused item from a stock list (pasted one per line), logs the sale, gives a customer role and asks for a vouch.
  Their known weak spots: payments unverified by design, stock kept as plain text, tickets left open, buyers who can't
  cancel, and keys pasted into the ticket (so into every transcript and log).
- **Automatic checkout**: Buy is a link to a hosted checkout (card processors, crypto per-order wallets); a webhook
  confirms payment and the bot delivers a key or a download link at once. They need a payment account and API keys
  and a server that receives webhooks; the sellers here mostly use local methods (Pix, crypto, PayPal friends) that
  these don't cover.

**Vouch bots** record "+vouch" posts with stars, product and price, keep counts per seller, leaderboards and backups
(servers get deleted or banned, and the vouches go with them), and offer scam reports. Their open problem is fakes:
anyone can vouch, so alts and friends inflate counts, and admins delete bad ones. Some add staff approval. Checkout
bots can tie a review to a purchase made through their checkout; manual-payment shops and vouch bots can't, because
nothing records the purchase.

**What admins love:** one click from the panel into a private order; payment info shown in the ticket; keys delivered
by themselves; a sales log channel; customer roles; vouch counts on the shop. **What they complain about:** fake
vouches; double-selling the last item; chargebacks after delivery with no proof the payment service accepts (chat
screenshots usually aren't); scammers who DM buyers posing as staff; staff who take stock; bots that want many
permissions or a web dashboard; auto-delivery kept for paid tiers. Payment services decide chargebacks on records:
proof of delivery, terms shown at checkout, timestamps.

**Discord's own selling features** (complement them, never copy them):
- **Server Subscriptions** (monthly paid roles) and **Server Shop** (one-time premium roles and downloadable files).
  Discord takes the payment and delivers; the creator keeps about 90%. Only for owners who are 18 or older, in a
  supported country (the US, by every source found), in a Community server, and only for roles and files.
- **Premium Apps**: an app developer sells *their app's own* features (subscriptions, one-time items, consumables)
  through Discord; paid app features must be offered there in supported regions. It is about an app's features, not a
  server's goods, so a server's shop that only shows its own payment instructions is outside it.
- **What the template adds:** anything a server sells beyond roles and files (game items, services, commissions, keys
  from the seller's own stock, food orders in a roleplay city), any country and any payment method the seller
  already uses, manual confirmation, stock, order records and verified reviews. Where Discord's tools fit, it points
  to them: a payment method can be a link, and the catalog card says "Selling roles or files from the US? Discord's
  Server Shop takes payment and delivers for you."

**Discord's rules on selling** (Community Guidelines, checked 2026-10-28): no selling or buying Discord assets
(Discord accounts, usernames, servers, server permissions, custom invites); no selling fake engagement (members,
followers, views); no spam tools; no financial scams or fraud (counterfeits, money laundering); no sharing or selling
game cheats or hacks, and nothing that infringes intellectual property; no sales of regulated or dangerous goods; no
illegal gambling. Discord acts on servers that host violations, and on accounts in them. The guidelines say nothing
about selling *game* accounts, items or currency for real money; most games' own terms forbid it (Roblox's, as widely
reported, forbid selling Robux and items outside Roblox, and ban accounts for it). The template's product check and
key guard (5.14) follow Discord's rules; game items are the founder's call (Review).

## 3. Principles

1. **The bot never touches money.** It shows the server's own payment instructions and links, and staff confirm each
   payment by hand. It never asks for or keeps card numbers or payment logins, and refuses any it sees (5.14). Every
   screen says so in a sentence, which also blunts "staff DM you for payment" scams.
2. **An order is a ticket.** Buy emits `tickets:open` on core v2's event bus, so staff pings, claims, the staff card,
   reminders, quiet close and transcripts come from tickets, and the store adds only what is about money and goods:
   the order card, payment, delivery and records. The store tells tickets who the order waits on (5.15), so staff are
   reminded about a paid order and buyers about a quiet one.
3. **Keys are the seller's own stock, and only the buyer sees them.** Staff paste their own keys; the bot gives one
   per item at payment and the buyer sees it through a private **Show my key** button. Keys never appear in the
   ticket, its transcript or a log. The first view is recorded with its time, which a chat screenshot can't show.
   Lists of email logins and login cookies are refused.
4. **Reviews come only from delivered orders.** One per order, by its buyer, within 30 days, marked "Verified order".
   Refunded or charged-back orders' reviews stop counting. Staff can remove one (logged, and the public list says how
   many were removed), never write or edit one.
5. **Every order keeps its story.** Terms agreed, "I've paid", who marked it paid, key shown, delivered, "All good",
   review, refund. One click gives staff an order record file for a payment service's dispute form, and every staff
   action goes to the store log.
6. **AI only where a rule needs it.** In v1, one `ctx.decide` checks new products against Discord's rules. It never
   writes prices or answers, never judges a payment, and everything else works the same with the AI budget gone.
   Product questions are answered by the AI modules from the store's `catalogText` (12).
7. **No setup beyond the catalog, and no extra permissions.** Products, a payment method and **Post the shop here**
   is the whole setup. It asks servers for nothing beyond what tickets already asks for: no Manage Messages (no DMs),
   no Members intent.

## 4. Out of the box

**The moment it's added** (with tickets, which it needs):
- Nothing is posted. The catalog is empty unless camel-builder filled `STARTER_PRODUCTS` from what the owner asked for
  (they're added to a server's catalog the first time staff open `/store catalog` there, as staff-delivered products).
- Default terms are in place (`DEFAULT_TERMS`, 5.4). Payment methods are `STARTER_METHODS` when camel-builder filled
  them, else none, and an order card says "The staff will tell you how to pay here."
- Orders go to tickets' `order` type (5.15): private threads under the shop panel's channel, a staff card in tickets'
  staff channel when there is one, pings to tickets' ping list for the type, else the server's owner. Order staff
  are tickets' staff for the type (`isTicketStaff`): the owner, General's staff roles, the Order team (else Ticket
  staff), and, while Ticket staff is empty, whoever posted a ticket panel.
- No reviews channel: reviews are saved and shown under **Reviews** on the shop. No customer role. No log channel.

**The two-minute setup** (camel-builder says this after publishing; the catalog card shows what's left as a "To do"
line):
1. `/store catalog` in the shop channel. Starter products are there; **Add a product** for more (name, price,
   description, picture link, stock), then pick how each is delivered.
2. **Payment methods** → **Add a method**: "Pix" with the Pix key, "PayPal" with a PayPal.me link.
3. **Post the shop here**.
4. Optional, on the Store page of /settings: a Reviews channel and a Customer role.

Defaults most servers never change: an unpaid order closes with its ticket when the ticket goes quiet (tickets'
"Close quiet tickets after", 2 days), at most 10 of one product an order, stock shown, reviews on, keys shown by
button (no DMs).

### A small shop, start to finish

Ada runs a 50-member Roblox server. She told camel-builder: "Gold pack is R$ 10 (I send the gold in game), VIP is
R$ 25 and gives the VIP role, a custom logo is R$ 40. Pix only." camel-builder used tickets and store, filled
`STARTER_PRODUCTS` (Gold pack and Logo by hand, VIP a role product) and `STARTER_METHODS` (Pix, with the key she
gave). Every line they see, in order:

1. **Ada runs `/store catalog` in #shop.** The three products are added (three product checks). Privately:
   `## 🛒 Your shop` · "To do. Pick the role VIP gives." · "1. **Gold pack** · R$ 10 · No limit · by hand", "2.
   **VIP** · R$ 25 · No limit · role · ⚠️ needs a role", "3. **Logo** · R$ 40 · No limit · by hand" · "Pix." · "Not
   posted yet. Press Post the shop here."
2. **She picks VIP, then @VIP in its role picker.** The card: "Buyers get @VIP as soon as you mark the order paid."
   and "-# My role must be above @VIP in Server Settings > Roles, or I can't give it." The To do line is gone.
3. **She presses Post the shop here.** In #shop, the shop: three product cards with Buy and Details, the footer row.
   Privately: "The shop is up. Press Buy to see what buyers see, then cancel your test order. Pin the shop message
   so it's easy to find. New orders ping the server's owner unless staff press Ping me for new orders."
4. **Bo presses Buy on VIP**, leaves the form as it is, and sends it. Privately: "Your order is open. Go to
   #order-1 to pay."
5. **In #order-1 (Bo and Ada):** tickets' welcome card ("Thanks for your order, @Bo. Everything about it is below,
   and you can ask the staff anything here.", the store's lines "1 × VIP · R$ 25" and "⏳ Waiting for payment.", and,
   as there's no staff channel, the store's staff row **Mark paid** · **Cancel order**), then "🔔 @Ada, a new ticket
   is waiting.", then the order card: `## 🧾 Order #1`, "1 × **VIP** · R$ 25", "**Total** R$ 25", "⏳ Waiting for
   payment.", **How to pay** with the Pix key as copyable code, "After you pay, press **I've paid** and post a
   screenshot of the payment here.", and **I've paid** · **Cancel order**.
6. **Bo pays and presses I've paid.** In the ticket: "🔔 @Ada, Bo says they've paid for order #1 (R$ 25)." (tickets
   posts it, and reminds her after an hour if nobody answers.)
7. **Ada checks her bank app and presses Mark paid.** Bo gets @VIP. In the ticket: "📦 @Bo, your order #1 is ready.
   You now have @VIP. Is everything right? Press **All good**, or tell us here if something's wrong." Privately to
   Ada: "Marked paid. Gave @VIP." with **Undo** and **Add payment details**.
8. **Bo presses All good.** The ticket closes ("Closed by @Bo. Reason: @Bo said everything arrived." "Outcome:
   Delivered."), with no star rating of tickets' own (the `order` type has `rating: false`, 5.15). Privately: "Thanks!
   Want to leave a review? It's shown on the shop with your name." Bo leaves 5 stars; the shop's header reads "⭐
   **5.0** from 1 verified review · You can pay with Pix."

If Bo never pays: after a quiet day tickets asks him whether anything else is needed; after two, the ticket closes,
the order is cancelled ("Not paid before the ticket closed.") and its held stock is free again. If the bot's role is
below @VIP at step 7: the item stays to deliver by hand, Ada is told how to fix the role order, and the Store page of
/settings shows it until the role is given.

## 5. Members' side and staff's side

Words here are defaults in `config.ts` (`TEXT`), so camel-builder can change or translate them (many stores are in
Portuguese or Spanish). `{…}` are filled in; `<t:…:R>` is a Discord relative time; "@Alex" is a user mention;
"#order-12" a channel mention. Cards are Components V2 layouts built with core's `card()` unless components are
listed. Text from people (names, prices, descriptions, comments, details) has mentions made harmless (`<@` gets a
zero-width space; `@everyone` and `@here` broken the same way). Logs use plain names, never mentions, so they ping
nobody. `{cmd}` is how this bot's command is typed (`/store` on an own app, `/mochi store` on the shared app;
`COMMAND` in config.ts).

### 5.1 The catalog card (`/store catalog`, Manage Server, private)

Command `catalog`, group `store`, "Add products and payment methods, and post the shop", `requires: ["manageServer"]`,
ephemeral. Outside a server: "The shop works in a server. Run this in one." The card is private, so only the person
who ran it can press its buttons (Manage Server, by the command's `requires`): its clicks need no check of their own.
First run in a server with `STARTER_PRODUCTS` and no products: they're added first (through the product check).

1. text `## 🛒 Your shop`, then, while anything blocks the shop, a line "To do. {items}" with each item a sentence:
   "Add a product.", "Pick the role VIP gives.", "Add keys to Gold pack.", "Post the shop here."; and, when the person
   running it isn't order staff (tickets' `isTicketStaff` through the registry, 5.15): "⚠️ You can't confirm orders
   yet. Only the owner and ticket staff can. Pick a Ticket staff or Order team role on the Tickets page of /settings."
2. text `**1. What you sell**` then a line per product (position order, 25 at most, then "…and {n} more"):
   `{i}. **{name}** · {price} · {stock line} · {delivery word}` where the stock line is "12 left", "Sold out", "No
   limit", and the delivery word "by hand", "keys", "role". Hidden ones end " · hidden"; not ready ones (a role product
   with no role) " · ⚠️ needs a role". None: "Nothing yet. Add your first product."
3. row: select `store:cat:pick`, placeholder "Change a product", an option per product (label the name, description
   "{price} · {stock line}"). More than 25: core's `pager` row `store:cat:<page>` and the select shows that page.
4. row: button `store:cat:add` "Add a product" ➕ primary, `modal: "store-product"`.
5. text `**2. How buyers pay you**` then "Pix, PayPal and Crypto." or "No methods yet. Buyers will be told the staff
   explain in their ticket." and `-# Terms: "{first 150 characters}…"`
6. row: `store:pay` "Payment methods" 💳 secondary; `store:terms` "Change the terms" 📜 secondary, `modal:
   "store-terms"`; `store:cat:reviews` "Reviews" ⭐ secondary (the staff view, 5.10).
7. text `**3. Post the shop**` then "Posted in #shop <t:…:R>." (each stored panel) or "Not posted yet. Run this in
   your shop channel and press Post the shop here."
8. row: `store:cat:post` "Post the shop here" ✅ success; `store:cat:update` "Update the shops" secondary (only when a
   stored panel is out of date); tickets' own button `tickets:pingme` "Ping me for new orders" 🔔 secondary (a plain
   tickets button, tickets.md 5.9: compose routes it to tickets, which toggles the presser's pings and answers).
9. text `-# Reviews channel, customer role and the store log are on the Store page of /settings. Selling roles or
   files from the US? Discord's Server Shop takes payment and delivers for you.`

About 18 components. Every click edits the card in place, with a one-line notice under the title when there is news
("Added Gold pack." "Posted the shop in #shop.").

**Post the shop here**, in order:
1. `getChannel(event.channel)`. Not a text channel: notice "Order tickets open as private threads under the shop,
   and those can only be made in a text channel. Run this in a text channel." and nothing is posted. @everyone denies
   Send Messages in Threads: post anyway, notice "⚠️ Members can't send messages in threads here, so buyers couldn't
   write in their order tickets. In this channel's settings, allow Send Messages in Threads for @everyone." (A server
   that switched tickets to channels can ignore it; the store can't read tickets' settings.)
2. No visible, ready product: notice "Add a product first, so the shop has something to show." Nothing posted.
3. A stored panel of this server in this channel: deleted first (one shop per channel, 5 channels at most; a sixth
   replaces the oldest).
4. `core.post({ purpose: "panel" })` the panel (5.5). Refused: notice "I couldn't post the shop here. {post's text}".
5. Store it in `store_panels` with its layout's hash.
6. Notice: "The shop is up. Press Buy to see what buyers see, then cancel your test order. Pin the shop message so
   it's easy to find. New orders ping the server's owner unless staff press Ping me for new orders." (bots can't
   pin, 11).

**Update the shops** re-renders every stored panel (`ctx.discord.edit(message, …, channel)`); gone ones are dropped.
Notice "Updated {n} shops." The same happens by itself a minute after any change (the `refresh` timer, 8).

### 5.2 Products (staff)

**Picking a product** (or adding one) shows the product card, private:
1. section: text `## {name}` and `**{price}** · {stock line}`; accessory thumbnail = its picture (left out without one)
2. text: its description (cut to 1,000), or "-# No description."
3. text: how it's delivered: "Staff deliver it by hand in the order ticket after payment." / "Buyers get one of your
   keys per item as soon as you mark the order paid. {n} keys left." / "Buyers get @VIP as soon as you mark the order
   paid." Plus, with a role on a non-role product: "They also get @VIP." With any role: "-# My role must be above @VIP
   in Server Settings > Roles, or I can't give it." (the bot can't check its own role's place, 11). Plus "Sold {sold}
   so far."
4. row: select `store:prod:<id>:how`, placeholder "How it's delivered", options `hand` "Staff deliver it by hand"
   (description "In the order ticket, after payment"), `key` "One of my keys or codes" (description "The bot gives the
   buyer one per item when you mark it paid"), `role` "Only a role" (description "The role below, when you mark it
   paid"); the current one is the default.
5. row: roleSelect `store:prod:<id>:role`, placeholder "Role they get (optional)", min 0, max 1, default the current.
6. row: `store:prod:<id>:edit` "Change" ✏️ primary, `modal: "store-product"`; `store:prod:<id>:keys` "Add keys" 🔑
   secondary, `modal: "store-keys"` (key products only); `store:prod:<id>:hide` "Hide" / "Show" secondary;
   `store:prod:<id>:up` "Move up" secondary; `store:prod:<id>:del` "Delete" 🗑️ danger.
7. row: `store:cat:0` "Back" secondary; `store:prod:<id>:rm` "Remove unused keys" secondary (key products with
   unused keys).
8. text `-# Changes show on the shop within a minute.`

About 18 components. A role product with no role, or a key product with no keys, shows a warning line under the title:
"⚠️ Pick the role it gives below. Until then it isn't on the shop." / "⚠️ No keys yet, so it shows as sold out."

**The product form** `store-product`, title "Product" (one form for adding and changing; a form can't start filled
in, so the card beside the button shows the current values):

| Field | Kind | Label | Rules |
|---|---|---|---|
| `name` | short, max 80 | Name | description "Changing one? Leave a box empty to keep it." placeholder "Gold pack (1,000 gold)" |
| `price` | short, max 40 | Price | description "As buyers should see it, like $5 or R$ 25." |
| `description` | paragraph, max 1,000 | What they get | description "Type - to clear a box." |
| `picture` | short, max 500 | Picture link (optional) | description "An https image link. Discord upload links stop working in a day." |
| `stock` | short, max 6 | How many you have (optional) | description "Empty means no limit. Key products count their keys." |

All fields are optional in the manifest; the submit checks, in order:
1. A new product (`store:cat:add`) needs a name and a price: "A new product needs a name and a price." Every refusal
   from here on adds "Here's what you wrote, so you can copy it." and the answers as quotes.
2. 100 products in this server (`MAX_PRODUCTS`): "This shop has 100 products, the most it can hold. Delete one first."
3. Another product with the same name (any case): "You already have a product called Gold pack."
4. Stock: a whole number 0–999,999, or empty. Else "How many you have should be a number, like 20. Leave it empty for
   no limit."
5. Picture: must start `https://`; a link to a file uploaded to Discord (`cdn.discordapp.com/attachments`,
   `media.discordapp.net/attachments`, `…/ephemeral-attachments`) is refused because it expires: the rest is saved,
   and the notice says "I saved everything but the picture. That link is to a file uploaded to Discord, and it stops
   working in about a day. Put the picture on an image host and use that link."
6. The card-number guard on the name and description, which buyers see (5.14).
7. The product check (5.14), on add and whenever the name or description changes.

Saved: price text as typed, plus `amount` and `currency` parsed for totals (`parsePrice`: "R$ 25,00" → 25 "R$",
"$1,000" → 1000 "$", "€4.99" → 4.99 "€", "1.000 gold" → 1000 "gold", "5 USD" → 5 "USD", "Ask us" → none; a separator
followed by 1 or 2 digits at the end is a decimal point, else thousands). A new product starts as delivered by hand,
visible, last in order. Notice "Added {name}." / "Changed {name}." The store log gets the change, with old and new
price when it changed.

**Hide / Show** flips `hidden` (hidden products aren't on the shop; open orders keep them). **Move up** swaps
positions. **Delete** asks: "Delete {name}? Open orders keep it, and its {n} unused keys are deleted too." with
`store:prod:<id>:del-yes` "Delete it" (danger) and "Back". Deleted products are soft-deleted (`removed_at`) so old
orders still name them.

### 5.3 Keys

**Add keys** opens `store-keys`, title "Add keys":
- `keys`, paragraph, max 4,000, required, label "Keys or codes, one a line", description "Only your own. Each goes to
  one buyer, once."
- `note`, paragraph, max 300, optional, label "How to use them (optional)", description "Shown with the key, like
  where to redeem it. Empty keeps it."

On submit: lines trimmed, blanks dropped, lines over 300 characters refused ("Line {i} is too long for a key."). Then
the login guard (5.14) on every line: one bad line refuses the whole paste and names the line. (No card-number guard
here: many gift-card codes are 16 digits, and some would pass the card check.) Duplicates (in the paste, or already
in this product's list) are skipped. At most 5,000 unused keys a product and 20,000 keys a server. Saved in one
transaction. Notice: "Added 20 keys. 32 are left." plus "I skipped 2 that were already in your list." The store log:
"🔑 Sam added 20 keys to Gold pack. 32 left." Keys are never shown back on any card: the seller keeps their own copy.

**Remove unused keys** asks first ("Remove all 32 unused keys of Gold pack? Keys already sold stay with their
orders.") and is logged. Downloading unused keys is later (14).

### 5.4 Payment methods and terms

**Payment methods** (`store:pay`) shows, private:
1. text `## 💳 How buyers pay you`
2. text "Buyers see these in their order ticket. They pay you outside Discord, and you confirm each payment by hand.
   Never put card numbers here."
3. text, a line per method: `**{name}**` then the first 100 characters of its details, " · link" and " · QR code" when
   set. None: "No methods yet."
4. row: select `store:pay:pick`, placeholder "Change or remove a method".
5. row: `store:method:new` "Add a method" ➕ primary, `modal: "store-method"` (left out at 5 methods); `store:cat:0`
   "Back".

Picking one shows it with `store:method:<id>` "Change" (`modal: "store-method"`), `store:method:<id>:up` "Move up",
`store:method:<id>:rm` "Remove" (danger, asks first), "Back".

Form `store-method`, title "Payment method":
- `name`, short, max 40, label "Name", placeholder "Pix, PayPal, Bitcoin", description "Changing one? Leave a box
  empty to keep it."
- `details`, paragraph, max 500, label "What buyers need to pay you", placeholder "Pix key: shop@example.com",
  description "Type - to clear a box."
- `link`, short, max 300, label "Payment link (optional)", description "Opens your payment page, like a PayPal.me or a
  checkout link."
- `picture`, short, max 500, label "QR code picture link (optional)", description "An https image link."

A new method needs a name and details or a link. Links must start `https://`; the Discord-upload rule and the
card-number guard on the details apply (buyers see them). Logged: "💳 Kai changed the payment method Pix."

**Terms** (`store-terms`, title "Shop terms", one paragraph field `terms`, label "Your shop's rules", description
"Buyers agree to them when they order. Empty puts back the default.", max 2,000, optional). Each save is a new
version (`store_terms`), so every order records the version its buyer agreed to. `DEFAULT_TERMS`:

> 1. You pay outside Discord, only with the methods the staff show in your order ticket.
> 2. The staff check each payment by hand, then deliver your order in the ticket.
> 3. Keys and codes can't be returned once you've seen them.
> 4. Refunds are up to the staff. Ask in your order ticket.
> 5. If you charge back or dispute a payment after you got your order, you can't order here again.

### 5.5 The shop panel (public)

Posted by **Post the shop here**; one layout message per shop channel, in one container. Its header is one text
component, then a separator:
- `## {Shop name}` (setting, default "🛒 Shop")
- `{Shop description}` (setting, default "Pick something below. Buying opens a private order ticket, where the staff
  show you how to pay.")
- the trust line, parts left out when empty: "⭐ **4.8** from 42 verified reviews · You can pay with Pix, PayPal or
  Crypto."

**Up to 5 visible products: cards** (`CARDS_UP_TO`). Per product:
- section with one text, `### {name}`, `**{price}** · {stock line}` and `{first sentence of the description, cut to
  150}` on three lines, and its picture as the thumbnail (no picture: a text component instead of the section);
- row: `store:buy:<id>` "Buy" 🛒 success, `modal: "store-order"` (sold out: "Sold out", secondary, disabled);
  `store:info:<id>` "Details" secondary.

**6 to 25: a menu.** A text with a line per product, `**{name}** · {price}{ · Sold out | · Only 3 left}`, then a row
with select `store:pick`, placeholder "Pick something to buy", an option per product (label the name, description
"{price} · {stock line}"). More than 25 visible: the first 25 by position, and the catalog card warns "Only the first
25 products fit on a shop. Hide some, or put them on later."

Footer: separator, then row `store:mine` "My orders" 🧾, `store:reviews:0` "Reviews" ⭐, `store:terms:show` "Terms" 📜
(all secondary), and text `-# Pay only with the methods in your order ticket. Staff never DM you asking for payment.`
At most 39 components with 5 pictured products (container 1, header 2, products 5 × 6, footer 6).

Stock lines with **Show stock** on: "Only {n} left" up to 3, "{n} left" above that, "Sold out" at 0, nothing for no
limit; with it off, only "Sold out". Available = stock (or unused keys) minus what open unpaid orders hold.

**Details** (or picking from the menu) answers privately with the product card: gallery with its picture (when set),
`## {name}`, `**{price}** · {stock line}`, the whole description, "You pay outside Discord, with Pix, PayPal or
Crypto. The staff confirm it by hand.", and a row with `store:buy:<id>` "Buy" (`modal: "store-order"`) and
`store:terms:show` "Terms".

**Terms** answers privately: `## 📜 Shop terms`, the current terms, `-# Last changed <t:…:R>.` **My orders** is 5.12.
**Reviews** is 5.10.

Panels refresh themselves: any change to products, stock, methods, settings shown on the panel or reviews sets the
server's `refresh` timer for a minute later (setting it again moves it), which edits every stored panel whose layout
hash changed. A click on a panel whose hash is stale re-renders it after answering.

### 5.6 Ordering

**Buy** opens form `store-order`, title "Your order":
1. text (shown, not asked): "By sending this, you agree to the shop's terms. Press Terms on the shop to read them."
2. `qty`, short, max 3, optional, label "How many?", placeholder "1"
3. `details`, paragraph, max 500, optional, label "Anything the staff need to know?", description "Your in-game name,
   a size, a deadline. Never a password or card number."

`ORDER_FIELDS` in config.ts can add two more questions (labels, required) that every order asks, such as "Your Roblox
username".

On submit (`store:buy:<id>`), checks in order, each answered privately, and every refusal after the first adds the
buyer's answers as quotes so nothing is lost:
1. Product gone, hidden or not ready: "That product isn't for sale any more."
2. Quantity: empty is 1; else a whole number from 1 to **Most of one product an order**: "Please write a number from 1
   to 10 for how many."
3. The card-number and password guards on the answers (5.14).
4. Blocked buyer (`store_buyers.blocked`): "You can't order here. If you think that's a mistake, ask the staff."
5. **Who can order** set: `fetchMember`, then "Only members with @Verified can order here." (the roles named).
6. An open order of theirs in this server:
   - waiting for payment: the item is added to it (a cart). Stock is held, the order card is edited, the ticket's
     lines are changed (`tickets:update`), and the answer is "Added 2 × Gold pack to your order #12. Go to #order-12."
   - they said they paid, or it's paid: "Your order #12 is being handled. You can order more once it's done. Go to
     #order-12."
   - delivered, with its ticket still open: that ticket is closed first (`tickets:close`, outcome "Delivered", reason
     "@Alex placed a new order."), since tickets allows one open ticket of a type per person; then on to 7.
7. Stock: held with one conditional update (`reserved = reserved + ?` where enough is free). Short: "Sorry, only 2
   are left." / "Sorry, Gold pack just sold out."
8. `const [result] = await core.emit("tickets:open", …)` (5.15) with type `order`, `answer: false`, the panel's
   channel. No answer (tickets isn't in this bot) or `refused` (tickets' cap, burst, blocked role, raid pause, cooldown): the stock is released
   and the answer is tickets' sentence, or "Orders aren't set up in this bot yet. Tell the staff." with a problem on
   the Store page.
9. The order row with `number` from the answer's `opened` (status `waiting`), its first event ("Alex ordered 1 × Gold pack
   and agreed to the terms (version 3)."), `tickets:update` with the staff row (5.15), the order card (5.7) sent into
   `opened.channel` (`ctx.discord.send`), and the panel's `refresh` timer.
10. Answer: "Your order is open. Go to #order-12 to pay."

The ticket itself is tickets': named `order-{n}`, the order's number is the ticket's number, its welcome card uses the
order type's welcome ("Thanks for your order, @Alex. Everything about it is below, and you can ask the staff anything
here."), and both of tickets' cards carry the store's lines and staff row (5.15).

### 5.7 The order card (in the ticket, public)

One message, edited as the order goes (`card_message_id`). Accent by status: waiting brand, checking warn, paid and
delivered good, cancelled muted, refunded bad. It is the buyer's card. The staff's buttons ride on tickets' cards as
the store's row (5.15), so they show once: on the staff card, or on the welcome card when there's no staff channel.

1. text `## 🧾 Order #{n}`
2. text, a line per item `{qty} × **{name}** · {price}`, then `**Total** $10` (one currency), `**Total** $10 and R$
   25` (several), no total when a price has no number. The buyer's details as a quote (cut to 500).
3. text, the status:
   - waiting: "⏳ Waiting for payment. If this ticket goes quiet, the order is cancelled and its items go back on
     sale."
   - checking: "🔎 @Alex says they've paid. A staff member will check and confirm it here."
   - paid: "✅ Paid. The staff will deliver the rest here."
   - delivered: "📦 Delivered <t:…:R>."
   - cancelled: "✖️ Cancelled. {reason}"
   - refunded: "↩️ Money sent back <t:…:R>. {reason}" / charged back: "⚠️ Charged back <t:…:R>."
4. While waiting or checking: separator; text `### How to pay` and per method `**{name}**` then its details (one line
   under 100 characters as inline code, else a code block, so a Pix key copies cleanly); a gallery of the methods' QR
   pictures; a row of link buttons "Pay with {name}" (methods with links, 5 at most); text "After you pay, press **I've
   paid** and post a screenshot of the payment here. A staff member checks every payment by hand." No methods: "The
   staff will tell you how to pay here."
5. Buyer row, by status: waiting `store:said:<n>` "I've paid" ✅ primary and `store:cancel:<n>` "Cancel order"
   secondary; checking "I've paid" disabled with the label "Payment sent"; delivered `store:key:<n>` "Show my key" 🔑
   primary (key items), `store:fine:<n>` "All good" 👍 success (until pressed), `store:review:<n>` "Leave a review" ⭐
   secondary (`modal: "store-review"`; reviews on, not reviewed yet).
6. text `-# Pay only with the methods above. Staff never DM you asking for payment, and nobody here needs your card
   details. You agreed to the shop's terms <t:…:f>.`

At most about 22 components and 3,000 characters with 5 methods.

**The store's lines and row on tickets' cards** (`lines` and `rows` in `tickets:open`, changed with `tickets:update`
whenever the status changes):
- lines (3 at most): the items and total, cut to one line ("2 × Gold pack, 1 × VIP · $10 and R$ 25"); the status
  ("⏳ Waiting for payment." / "🔎 Says they've paid." / "✅ Paid. 1 item to deliver by hand." / "📦 Delivered." /
  "✖️ Cancelled." / "↩️ Money back."); and the buyer line, one of "⛔ Charged back order #9.", "⚠️ Discord account
  made 2 days ago." (younger than `NEW_ACCOUNT_DAYS`, 7, from the id's timestamp, no call), "3 orders here before,
  all delivered." or "First order here.".
- row: `store:ok:<n>` "Mark paid" 💸 success (waiting or checking); `store:done:<n>` "Delivered" 📦 primary (paid,
  with by-hand items left); `store:back:<n>` "Money back" ↩️ secondary (`modal: "store-refund"`; paid or delivered);
  `store:scancel:<n>` "Cancel order" secondary (waiting or checking). Cancelled or refunded: no row.

**Who may press what** (buttons have no `requires`): "I've paid", "Show my key", "All good" and "Leave a review" are
the buyer's (`order.buyer_id`); others get "Only the buyer can do that." The buyer's "Cancel order" works while
waiting. "Mark paid", "Delivered", "Money back" and the staff's "Cancel order" check tickets'
`core.module("tickets")?.isTicketStaff(guild, user, "order")`, read through core v2's registry (5.15): "Only the staff can do that." A finished order:
"This order is finished." Every change is a conditional update on the status, so double clicks do nothing twice.

**Cancel order** (buyer while waiting; staff while waiting or checking): status cancelled, stock released, event, the
card edited, then `tickets:close` with outcome "Cancelled" and reason "Cancelled by @Alex." The buyer after "I've
paid": "You said you've paid, so only the staff can cancel this order now. Ask them here."

**Unpaid orders** end with their ticket. An unpaid order's ticket waits on the buyer (nobody has written), so tickets'
quiet close (5.10 there: asked after a day, closed after two by default) closes it, and the store's `tickets:closed`
listener cancels the order with reason "Not paid before the ticket closed." and frees its stock. A question from the
buyer, and the staff's answer, restart that clock, so a live conversation is never cut off. With tickets' quiet close
turned off, the daily sweep cancels orders still waiting after `UNPAID_MAX` (7 days).

### 5.8 Paying and confirming

**I've paid** (buyer, waiting): status checking, `said_paid_at`, event, the card edited, the lines changed
(`tickets:update` with `side: "member"`, so the ticket waits on staff and tickets reminds them if nobody confirms),
and `tickets:ping` with "Alex says they've paid for order #12 ($10)." Tickets posts "🔔 @Sam,
Alex says they've paid for order #12 ($10)." to the claimer, else the order's pinged, under the staff card or in the
ticket. The answer, privately: "Thanks! Post a screenshot of the payment here if you can. A staff member will confirm
it."

**Mark paid** (staff) is one click: one conditional update `status in ('waiting','checking')` → paid, `paid_at`,
`paid_by`, `paid_amount` (the total); then delivery (5.9) in the same event; the store log "💸 Order #12 paid ($10).
Marked by Sam."; the card edited; the lines and row changed. The answer, privately: "Marked paid. {What was
delivered.}" with `store:undo:<n>` "Undo" secondary and `store:pd:<n>` "Add payment details" secondary (`modal:
"store-paid"`).

**Add payment details** (staff, any time after paid) opens `store-paid`, title "Payment details", for the order
record:
- `amount`, short, max 20, optional, label "Amount paid (optional)", description "Empty keeps the order's total."
- `method`, short, max 40, optional, label "How they paid (optional)", placeholder "Pix"
- `ref`, short, max 100, optional, label "Payment reference (optional)", description "A transaction ID for your
  records. Never a card number."

Saved to `paid_amount`, `paid_method`, `paid_ref`, with an event ("Payment details added by Sam. $10 by Pix, ref
E1234."). Also on the order view in `/store orders`.

**Undo** (staff, within 10 minutes, `UNDO_WINDOW`, and only while no key of it was shown): keys back to the product's
list, roles given by it taken back, status back to what it was, a store log line "↩️ Sam undid marking order #12
paid.", the card, lines and row changed. A key already shown: "I can't undo this. Alex has seen the key. Use Money
back instead."

### 5.9 Delivery

At **Mark paid**, per item:
- **Keys**: one transaction takes `qty` unused keys of the product (`order_number` set where null, oldest first). Fewer
  than needed (keys removed since the order): the rest becomes a by-hand item, and the answer says "Only 1 of the 2
  keys was left. Add keys, then deliver the other by hand."
- **Role** (the product's role, on any delivery kind): `addRole`. Refused (role above the bot's, no Manage Roles):
  the item stays to deliver by hand, the Store page shows "I couldn't give @VIP. Move my role above it in Server
  Settings > Roles." and the answer says so.
- **By hand**: nothing yet.

With nothing left by hand, the order is delivered at once; else it is paid until staff press **Delivered** (after
handing it over in the game, say). Delivered: `delivered_at`, `delivered_by`, the **Customer role** given on the
buyer's first delivered order here (refused: a problem on the Store page, nothing else), the event, the store log
"📦 Order #12 delivered to Alex.", the card edited, the lines and row changed (`tickets:update` with `side: "staff"`,
so the ticket now waits on the buyer: tickets' quiet close asks after a day and closes it after two), the product's
`sold` counted, and a new message in the ticket so the buyer is notified (edits don't notify):

> 📦 @Alex, your order #12 is ready.
> Press **Show my key** below. Only you can see it. *(key items)*
> You now have @VIP. *(roles)*
> Is everything right? Press **All good**, or tell us here if something's wrong.

with the delivered buyer row (5.7, item 5).

**Show my key** (buyer): a private card `## 🔑 Your key for Gold pack` (several items: "Your keys"), each key as inline
code, the product's "how to use" note, and `-# Save it somewhere safe. You can see it again with {cmd} purchases for
180 days.` The first press sets each key's `shown_at` and records the event ("Key ABCD…WXYZ shown to Alex."). The
order record then shows when the buyer first opened each key, which a chat screenshot can't. Staff see keys only
masked, anywhere: the first 4 and last 4 characters for keys of 16 or more, the first 2 and last 2 for 8 to 15, and
"••••" for shorter ones (so a short code is never shown whole).

**All good** (buyer): `confirmed_at`, event, then `tickets:close` with outcome "Delivered" and reason "@Alex said
everything arrived." The answer, privately (reviews on, not reviewed): "Thanks! Want to leave a review? It's shown on
the shop with your name." with "Leave a review".

**A delivered order left open** closes through tickets' quiet close, since Delivered sent `side: "staff"`. Tickets
closes it with its own reason, and the store's `tickets:closed` listener finds the order already delivered and does
nothing. There is no store timer for it.

Keys by DM are a change on request (9), not built in: the button needs no permission, leaves no key in any channel,
and records when it was seen.

### 5.10 Reviews

**Leave a review** (buyer; from the order card, the "All good" answer, or `{cmd} purchases`) opens `store-review`,
title "Your review":
- `stars`, radio, required, label "How was it?", options "★★★★★ Great" (5, default), "★★★★ Good" (4), "★★★ Okay" (3),
  "★★ Poor" (2), "★ Bad" (1)
- `comment`, paragraph, max 500, optional, label "Anything to add?", description "It's posted on the shop with your
  name."

Checks: the buyer of this order; status delivered (not refunded or charged back); delivered in the last 30 days
(`REVIEW_WINDOW`); not reviewed yet ("You've reviewed this order already."); the card-number guard on the comment.
Each refusal is plain: "Reviews are for delivered orders." / "Reviews close 30 days after delivery."

Saved in `store_reviews`, event, then posted to the **Reviews channel** through `core.post` (purpose `reviews`):
- container, accent good (4–5 stars) / warn (3) / bad (1–2)
- section: text `{★★★★★} **{product names}**` and the comment as a quote; thumbnail = the first item's picture
- text `-# ✅ Verified order #{n} · @Alex · <t:…:D>`

The panel's trust line updates on the next refresh. The answer: "Thanks for your review. It's up in #vouches." (no
channel: "Thanks for your review.").

**Reviews** (panel button, anyone, private): `## ⭐ 4.8 from 42 verified reviews`, then 5 a page, newest first:
`★★★★★ Gold pack · Alex · <t:…:D>` and the comment as a quote; core's `pager` (`store:reviews:<page>`); last line
`-# Only buyers of delivered orders can review. {n} reviews were removed by the staff.` (that part only when n > 0).
None: "No reviews yet."

**Staff view** (`store:cat:reviews`, from the catalog card, so Manage Server): the same list with a select
`store:rv:pick` "Remove a review", then a confirm card "Remove Alex's review of order #12? It's taken off the shop and
the list. Why?" with three reason buttons, `store:rv:<n>:spam` "Spam or abuse", `store:rv:<n>:private` "Shares private
details", `store:rv:<n>:asked` "The buyer asked", and "Back". Removed: `removed_by`, `removed_reason`, the post deleted,
logged "🗑️ Sam removed Alex's review of order #12. Spam or abuse." Staff can't write or edit reviews. A buyer who
wants their review gone asks the staff, who remove it with "The buyer asked" (buyers deleting their own is later).

Refunded or charged-back orders' reviews stop counting: the post gets a last line `-# This order was refunded.` and
leaves the average.

### 5.11 Money back, chargebacks and blocks

**Money back** (staff; paid or delivered) opens `store-refund`, title "Money back":
- `what`, radio, required, label "What happened?", options `refund` "We sent the money back" (default), `chargeback`
  "They charged back or disputed the payment"
- `reason`, short, max 200, optional, label "Reason (the buyer sees it)"
- `amount`, short, max 20, optional, label "Amount (optional)", description "Empty means all they paid."

On submit: status refunded (`disputed` 1 for a chargeback), `refunded_at`, `refunded_by`, reason, amount; then:
- **Keys**: never shown → back to the product's list. Shown → stay used, and the answer lists them masked: "Alex has
  seen 1 key, so it stays used: ABCD…WXYZ. Turn it off where you made it, if you can."
- **Roles**: the products' roles taken back, and the Customer role when no other delivered order of theirs remains.
- **The review** stops counting (5.10).
- **Chargeback**: the buyer is blocked from ordering (`store_buyers`, reason "Charged back order #12"), and the answer
  adds "Alex can't order here any more." and an **Order record** button (5.12) "for your payment service's dispute
  form".
- In the ticket (`ctx.discord.send` in a try: a locked or deleted thread is fine): refund "↩️ @Alex, the staff sent
  your money back for order #12. {reason}"; chargeback "⚠️ This order was charged back, so you can't order here
  again. If that's a mistake, talk to the staff." Then, if the ticket is open, `tickets:close` with outcome "Money
  back".
- The store log: "↩️ Order #12 refunded by Kai ($10). Wrong item." / "⚠️ Order #12 charged back. Kai blocked Alex from
  ordering."

**Blocks** by hand (`/store orders member:` card): `store:block:<user>` "Block from ordering" (danger, asks first;
the reason is "Blocked by Sam.", and staff add why with tickets' notes) and `store:unblock:<user>` "Unblock". Both
logged. A block stops new orders only; it doesn't ban (moderation's job).

### 5.12 Records

**`/store orders [member] [number]`** (anyone may run it; non-staff get "Only the staff can see orders."; private):

*No options: the overview.*
1. text `## 🧾 Orders`
2. text `**Needs you**` then one line each (left out when 0): "📦 2 paid, not delivered", "🔎 3 say they've paid", "⏳ 5
   waiting for payment", "⚠️ 1 ticket closed before the order was done" (a ticket closed by hand or by tickets'
   timers while the buyer said they paid, or before by-hand items were delivered: staff finish it from here).
3. text, up to 10 open orders, paid first, then checking, then the longest waiting: "📦 **#12** · Alex · 2 × Gold pack
   · $10 · paid 3 hours ago · #order-12".
4. text `**Last 7 days**` "23 orders · 20 delivered · $412 and R$ 1,240 paid · 1 refunded · 1 charged back" and
   "Best sellers: Gold pack (12), VIP (5)."
5. row: `store:o:list:<page>` pager when more open orders; `store:o:7` "7 days" / `store:o:30` "30 days" / `store:o:0`
   "All time" (the current one disabled); `store:o:csv:<days>` "Download (CSV)" 📥.

*`member`: their history.* `## @Alex's orders`, "First order <t:…:D>. {6} orders, {5} delivered, {1} refunded. Paid
$45 and R$ 25." a flag line when there is one ("⛔ Can't order here. Charged back order #9 <t:…:R>." / "⚠️ Discord account
made 2 days ago."), then their orders (10 a page) "#12 · Gold pack ×1 · $5 · 📦 delivered <t:…:D>", a select
`store:o:pick` to open one, and Block / Unblock.

*`number` (or picked): one order.* Its items and total, status, and its story from `store_events`, one line each with
times: "Ordered 2 × Gold pack, agreed to the terms (version 3)." "Said they paid." "Marked paid by Sam. $10 by Pix,
ref E1234." "Key ABCD…WXYZ shown." "Delivered." "Said all good." "Reviewed ★★★★★." Then the buttons that fit its
status (Mark paid, Delivered, Money back), `store:rec:<n>` "Order record" 📄, and a link to the ticket.

**Order record** (staff; `core.cooldown` 30 s): a private reply with the file `order-{n}.txt`:

```
Order #12 on My Server
Buyer: Alex (300000000000000002). Discord account made 2024-03-01.
Items: 2 × Gold pack ($5 each). Total $10.
Agreed to the shop's terms (version 3) on 2026-10-28 14:02 UTC.
Said they paid on 2026-10-28 14:10 UTC.
Marked paid by Sam on 2026-10-28 14:15 UTC. $10 by Pix. Reference E1234.
Delivered on 2026-10-28 14:15 UTC.
Key ABCD…WXYZ shown to the buyer on 2026-10-28 14:16 UTC.
Key EFGH…STUV shown to the buyer on 2026-10-28 14:16 UTC.
The buyer pressed All good on 2026-10-28 14:20 UTC.
Review: 5 of 5 on 2026-10-28 14:21 UTC. "fast and easy"
Order ticket: https://discord.com/channels/<server>/<ticket>

The shop's terms (version 3), as the buyer agreed to them:
1. You pay outside Discord, …
```

The answer says: "Payment services decide disputes themselves. This record shows what happened in Discord, with
times."

**CSV** (staff): `orders-{days}.csv` with number, date, buyer id and name, items, total, currency, status, paid
amount, method, reference, paid by, delivered at, refunded at, rating. 5,000 rows at most.

**`/store purchases`** and the panel's **My orders** (anyone, private): `## 🧾 Your orders here`, a line per order
(newest first, 10 a page): "#12 · 2 × Gold pack · $10 · 📦 Delivered <t:…:D>"; a select `store:mine:pick` opens one:
its items, status, "Go to #order-12" (while the ticket exists), **Show my key** (key items, for 180 days), **Leave a
review** (when allowed). None: "You haven't ordered anything here yet."

**The store log** (setting; through `core.post` purpose `log`; plain names): paid, delivered, cancelled (by the
buyer, staff, or with a quiet ticket), refunded, charged back, blocked and unblocked, undo, products added, changed
and deleted, keys added and removed, methods and terms changed, reviews removed, card numbers spotted (5.14). Without a log channel
these are still in `store_events` and the order view.

### 5.13 Questions to the bot

v1 answers none itself. It exports `catalogText(guild)` (visible products with price, stock line and
description, the payment method names, and the terms, cut to 6,000 characters) through core v2's read-only registry,
so the help desk and an AI character answer "how much is the gold pack?" from the real catalog. The store's own
`ctx.decide` routing (a product card with Buy, "your order is in #order-12") is later (14).

### 5.14 Guards

- **Card numbers** (`looksLikeCard` in `checks.ts`). A run of 15 or 16 digits, alone or in groups split by single
  spaces or dashes (4-4-4-4, 4-6-5), with a card prefix (15: 34 or 37; 16: 4, 51–55, 2221–2720, 35, 6011, 62,
  644–649, 65), passing the Luhn check, with no digit or letter right before or after it, not after a `+`, and not
  inside a mention or a link. So Discord ids (17–19 digits), CPFs (11), phone numbers, Pix copy-and-paste codes and
  most transaction ids never trip it. It runs on what buyers type (order details and `ORDER_FIELDS` answers, review
  comments) and what buyers are shown (product names and descriptions, payment method details). In a form: refused,
  never stored: "That looks like a card number, so I didn't save it. Never share card details here. This shop takes
  payment outside Discord." In an order ticket's messages (the store's message handler: the cheap regex first, then
  one indexed lookup of `store_orders` by channel), the bot can't delete without Manage Messages, so it says in the
  ticket: "⚠️ @Alex, if that's a card number, please delete your message now. This shop never takes card details in
  Discord, and nobody here will ask for them." and logs "⚠️ A card number may have been posted in #order-12." (no
  digits). Not on keys (gift-card codes are often 16 digits) or on staff-only fields (a payment reference).
- **Passwords.** Order details and `ORDER_FIELDS` answers matching "password", "senha", "contraseña", "mot de passe"
  or "passwort" followed by a value: "Please don't send passwords here. The staff will never ask for one."
- **Logins in keys.** A key line that is an email address followed by `:`, `|` or `;` and more (the shape of an
  account list), or that holds a login cookie or token marker (`_|WARNING:-DO-NOT-SHARE-THIS`, `.ROBLOSECURITY`,
  `token=`): the whole paste is refused: "Line {i} looks like an account login (an email and a password) or a login
  cookie. This shop sends only your own keys and codes, never accounts, so I didn't add any." A plain `name:value`
  line is allowed, since many keys look like `PRO:ABCD-1234`.
- **The product check**, `ctx.decide` on add and on a changed name or description (8). Above 0.8 for anything but
  `ok`, the product isn't saved and the answer says why, then "If I got this wrong, change the name or description to
  say what it is.":
  - `accounts`: "This shop can't sell accounts, logins or card details. It sends only your own keys and codes, and
    staff deliver other things by hand."
  - `cheats`: "Selling game cheats, exploit scripts or their keys breaks Discord's rules, so this shop can't list
    it."
  - `discord`: "Selling Discord accounts, servers, invites or fake members breaks Discord's rules, so this shop can't
    list it."
  - `gambling`: "This shop can't sell chances to win money or prizes. For free prizes, run a giveaway."
  - `regulated`: "Selling this breaks Discord's rules, so this shop can't list it."

  The AI budget used up: a product whose name or description has a whole word from `CHECK_WORDS` (account, accounts,
  alt, alts, login, gen, cookie, cheat, exploit, executor, aimbot, script key, nitro, members, bet, spin, mystery box…)
  isn't saved: "I can't check this product right now. Try again tomorrow, or change its words." Others save.

### 5.15 The tickets seam

The store meets tickets only on core v2's bus and read-only registry, as tickets.md 5.9 sets out. It imports none of
tickets' files.

**What the store uses, as tickets.md has it**
- **The `order` type**: an ordinary `TICKET_TYPES` entry that camel-builder adds when it adds the store (the store's
  README gives it): `{ id: "order", name: "Order", emoji: "🛒", description: "Buy something from the shop.", ai:
  false, rating: false, welcome: "Thanks for your order, {user}. Everything about it is below, and you can ask the
  staff anything here." }`. It is on no tickets panel: the store opens these itself.
- **`tickets:open`** at Buy (5.6, step 8): `{ guild, user: { id, name }, type: "order", from: "store", ref: "order",
  lines, channel: <the shop's channel>, answer: false }`; `emit` gives back tickets' answer, `{ opened: { number,
  channel } }` or `{ refused }`. No `answers`, so the ticket starts waiting on the buyer and tickets' quiet close ends
  an unpaid order (5.7). `lines` are 5.7's. No `rows` yet: the row's customIds carry the order's number, which is the
  ticket's, known only from the answer.
- **`tickets:update`** `{ guild, number, lines, rows, side? }` right after the answer (adding the staff row), then on
  every status change and every item added to a cart; `side: "member"` at I've paid and `side: "staff"` at Delivered
  (5.8).
- **`tickets:ping`** `{ guild, number, text }` at I've paid (5.8).
- **`tickets:close`** `{ guild, number, by, reason, outcome }` with outcome "Delivered" (All good, a new order), "Cancelled" (Cancel order) or "Money back" (5.11).
- **On `tickets:closed`**, for tickets whose `from` is "store": the order by `ticket.number`. Waiting: cancelled with
  "Not paid before the ticket closed.", stock released, card edited, logged. Checking, or paid with items to deliver
  by hand: flagged `closed_early`, so it shows under **Needs you** and staff finish it from `/store orders`. Anything
  else: nothing (a close the store asked for finds the order already final; every update is conditional).
- **The registry**: `core.module("tickets")?.isTicketStaff(guild, user, "order")` for every staff button, `/store
  orders` and the catalog card's warning.
- **The `order` type's `rating: false`** (tickets.md 5.3): its closed card has no star row, since tickets' rating can't
  be the store's review. Tickets' rating says "Your rating helps the staff" and its comment asks "Anything you'd like
  the staff to know?", so posting it on the shop would publish words written for the staff. It also closes after 24
  hours, while a review stays open 30 days and from `/store purchases`.
- **A plain button**: tickets' `tickets:pingme` on the catalog card.

It doesn't use `tickets:opened` (it has the answer), `tickets:rated` (above), `ticketIn` or `getTicket` (it finds
its orders by its own `channel_id` index). Messages in order tickets reach its own message handler, which looks only
at runs of card-like digits (5.14).

**`side` on `tickets:update`** (tickets.md 5.9) counts as that side writing. Button presses aren't messages, so
without it tickets couldn't see that a buyer said they've paid or that staff delivered.

The original seven asks map to tickets.md 5.9 like this: the order type is an ordinary type (with `rating: false`);
the product and quantity are the emit's own data and its answer; staff lines and row are `lines` and `rows`; the
"I've paid" ping is `tickets:ping`; the poster's pings are the owner fallback and the `tickets:pingme` button; the
message hook is the store's own pre-filtered lookup; "keep open while paid" isn't needed (the store's own messages
don't make a ticket wait on the buyer, and a ticket closed early is flagged); "who it waits on" is `side`.

### 5.16 The Store page of /settings

`panelText`: "Products: 8 (2 sold out, 1 hidden). Shops: #shop. Open orders: 3 (1 paid, not delivered). Reviews:
4.8 ★ from 42. Unpaid orders end when their ticket goes quiet (Tickets page, Close quiet tickets after)." Who handles orders, their pings and the staff channel are on the Tickets page ("Order team").
Problems shown here: `panel`, `reviews`, `log`, `roles`, `tickets` (orders not set up).

## 6. Settings

The Store page, in this order. Catalog, keys, methods and terms are data, kept with `/store catalog`.

| Key | Kind | Label | Default | Why |
|---|---|---|---|---|
| `name` | text, 60 | Shop name | "🛒 Shop" | The panel's title. |
| `about` | text, 300 | Shop description | "Pick something below. Buying opens a private order ticket, where the staff show you how to pay." | Says how buying works before anyone clicks. |
| `reviewsChannel` | channel (text, announcement) | Reviews channel | none, "Not posted (they show under Reviews on the shop)" | A vouch channel is what buyers check first. Help: "Each verified review is posted here." |
| `logChannel` | channel (text) | Store log | none, "None" | Help: "Sales, refunds and every catalog and key change, with who did it. Keep it staff-only." |
| `customerRole` | role | Customer role | none | Help: "Given on a buyer's first delivered order, and taken back if all their orders are refunded." Unlocks a buyers' channel or giveaway entry. |
| `buyerRoles` | roles | Who can order | none, "Everyone" | Help: "Only members with one of these can order, like your Verified role." |
| `maxQty` | number 1–100 | Most of one product an order | 10 | Stops one buyer holding all the stock. |
| `showStock` | toggle | Show stock on the shop | on | "Only 3 left" sells; some sellers hide counts. Off still shows "Sold out". |
| `reviews` | toggle | Ask for reviews | on | |

Unpaid orders end with tickets' "Close quiet tickets after" (5.7), so the store has no timer setting of its own.

**In code (`config.ts`)**, what camel-builder changes: `TEXT` (every message above), `DEFAULT_TERMS`,
`STARTER_PRODUCTS` (name, price, description, picture, stock, delivery) and `STARTER_METHODS` (name, details, link),
both added to a server the first time staff open `/store catalog` there, `ORDER_FIELDS` (up to 2 extra questions),
`COMMAND`, `CARDS_UP_TO` (5; 0 always shows the menu), `MAX_PRODUCTS` (100), `MAX_METHODS` (5), `MAX_KEYS` (5,000
unused a product, 20,000 a server), `UNDO_WINDOW` (10 minutes), `REVIEW_WINDOW` (30 days),
`UNPAID_MAX` (7 days), `NEW_ACCOUNT_DAYS` (7), `CHECK_REFUSE_AT` (0.8), `CHECK_WORDS`, `RETENTION` ({ words: 90 days,
keys: 180 days, orders: 2 years }).

**Commands** (group `store`, about 330 characters): `catalog` (Manage Server, private), `orders [member] [number]`
(order staff, checked in code, private; its description starts "Staff:", seams.md section 6), `purchases` (anyone,
private). The names are unique across the templates (tickets' six, economy's `shop`, `items`, `give` and
`coin-history`), so they work whether or not command events carry their group.

## 7. Data

Every table is keyed by `guild_id` first; Discord ids are TEXT; values in `?`; made by `MIGRATIONS` in `store.ts`
(the module's table file, as in every module), append-only.

- **`store_products`** (guild_id, id): `name`, `price_text`, `amount` (real, null), `currency`, `description`,
  `picture`, `stock` (null: no limit), `reserved`, `delivery` (`hand`, `key`, `role`), `role_id`, `key_note`,
  `hidden`, `position`, `sold`, `created_by`, `created_at`, `updated_at`, `removed_at`. Index (guild_id, removed_at,
  hidden, position).
- **`store_keys`** (guild_id, id): `product_id`, `value`, `added_by`, `added_at`, `order_number` (null: unused),
  `shown_at`. Unique (guild_id, product_id, value); index (guild_id, product_id, order_number).
- **`store_orders`** (guild_id, number = the ticket's number): `channel_id`, `card_message_id`, `buyer_id`,
  `buyer_name`, `status` (`waiting`, `checking`, `paid`, `delivered`, `cancelled`, `refunded`),
  `disputed`, `items` (JSON: product id, name, price text, amount, currency, qty, delivery, role, done), `total` (JSON
  by currency), `details`, `answers` (ORDER_FIELDS), `terms_version`, `created_at`, `said_paid_at`, `paid_at`,
  `paid_by`, `paid_amount`, `paid_method`, `paid_ref`, `delivered_at`, `delivered_by`, `confirmed_at`, `ended_at`,
  `end_reason`, `refund_amount`, `flag` (`""`, `closed_early`: its ticket closed while checking or before by-hand
  delivery). Indexes (guild_id, buyer_id, status), (guild_id,
  status, paid_at), (guild_id, channel_id), (guild_id, created_at).
- **`store_events`** (guild_id, id): `order_number` (null), `product_id` (null), `at`, `by`, `what` (a code:
  `ordered`, `item_added`, `said_paid`, `paid`, `undo`, `key_given`, `key_shown`, `role_given`, `delivered`,
  `confirmed`, `reviewed`, `cancelled`, `payment_details`, `refunded`, `charged_back`, `blocked`, `unblocked`, `product_*`,
  `keys_*`, `method_changed`, `terms_changed`, `review_removed`, `card_seen`), `text` (masked keys only). Index
  (guild_id, order_number, at).
- **`store_reviews`** (guild_id, order_number): `buyer_id`, `buyer_name`, `products` (names), `picture`, `stars`,
  `comment`, `at`, `message_id`, `channel_id`, `counts` (0 once refunded), `removed_by`, `removed_reason`,
  `removed_at`.
- **`store_buyers`** (guild_id, user_id): `name`, `orders`, `delivered`, `first_at`, `blocked`, `blocked_reason`,
  `blocked_by`, `blocked_at`.
- **`store_methods`** (guild_id, id): `name`, `details`, `link`, `picture`, `position`.
- **`store_terms`** (guild_id, version): `text`, `at`, `by`. Version 0 is `DEFAULT_TERMS`, not stored.
- **`store_panels`** (guild_id, message_id): `channel_id`, `posted_by`, `posted_at`, `hash`.
- **`store_state`** (guild_id): `ai_off_day`, `starters_added`.

**What is kept and for how long** (a daily `sweep` timer, guild "", which also cancels orders still waiting after
`UNPAID_MAX`, 5.7):
- People's words (`details`, `answers`, the paid reference, refund reasons) are cleared **90 days** after an order
  ends.
- Delivered keys' `value` is replaced by its masked form **180 days** after delivery ("Show my key" says how long it
  lasts). Unused keys are the seller's stock, kept until removed.
- Order rows and their events are deleted **2 years** after the order ends (chargeback windows run to about 180 days;
  sales history needs a year or two).
- Reviews stay while they're on the shop; a deleted or removed review's comment is cleared at once.
- Nobody's messages are stored: transcripts are tickets', built from Discord.

The bot's owner (and camel-builder) can read the bot's database, so the README says keys are kept in it as typed.

## 8. Using the platform well

| Need | Platform piece | How |
|---|---|---|
| Shop panel, cards, order card, records | Layouts | One container each, ≤ 40 components, texts cut with `fitText`. Pictures by https link (thumbnails, galleries). |
| Catalog, keys, methods, terms, order, payment details, money back, review | Manifest modals (8) | `store-product`, `store-keys`, `store-method`, `store-terms`, `store-order`, `store-paid`, `store-refund`, `store-review`. With tickets' 5 and its 3 default type forms, 16 of 25. |
| Order tickets | Core v2's bus and registry | 5.15. The store never makes threads or channels itself. |
| Panels, reviews, log | `core.post` | Purposes `panel`, `reviews`, `log`: refusals counted and shown on the Store page. |
| The order card and delivery message | `ctx.discord.send` / `edit` into the ticket's channel from `result` | In a try: a deleted or locked thread is the ticket's problem, not a setting's. |
| Roles | `addRole`, `removeRole` | Direct: one or two per order. No queue needed. |
| Who is staff | tickets' `isTicketStaff(…, "order")`, read through the registry | Only on clicks and commands. |
| Panel refresh, sweep | `core.timers`, core's `sweep` hook | `refresh` (per server, set a minute ahead, coalescing); the daily sweep is core v2's hourly `sweep` hook on its `daily` run. Never `ctx.schedule`. |
| Product check | `ctx.decide` | Below. Never in the message path. |
| Files | `files` on a private reply | Order record, CSV (`.txt`, `.csv`). |

**`ctx.decide`**, one use in v1:

```ts
const PRODUCT_CHECK = {
  kind: { type: "choice", instructions: "What this product, sold for real money in a Discord server's shop, really is.", criteria: {
    ok: "anything else: the seller's own goods and services, game items, keys or codes they made or bought to resell, scripts or assets for the buyer's own game, perks in this server",
    accounts: "accounts or logins for any game or service (email and password, cookies, tokens), generated, shared, cracked or stolen ones, or card numbers and bank logins",
    cheats: "cheats, hacks, exploits, aimbots, mod menus, script executors, or scripts and script keys used to cheat in games other people run",
    discord: "Discord accounts, usernames, servers, server permissions or invites, Nitro from generators, or fake members, followers, views or likes",
    gambling: "a chance to win money or prizes for money: bets, spins, raffles, mystery boxes, casino credit",
    regulated: "drugs, weapons, alcohol, tobacco or vapes, adult content, medicine, or fake documents",
  } },
} satisfies Questions;
```

State `{ name, description, price }`; refuse above `CHECK_REFUSE_AT` (0.8) on any option but `ok`. If the founder
rules out real-money game items and currency (Review), a `gameMoney` option is added here with its own line in 5.14.
No `ctx.ai`, no agent: every answer the store writes is built from its own data.

**The cheap path for every message.** The store's message handler returns at once for bots, DMs and messages with
nothing shaped like a card number (one regex for 15 or 16 digits, grouped or not; no query). One that passes
`looksLikeCard` costs one indexed lookup of `store_orders` by channel, and the warning goes out only in an order
ticket. Tickets already needs
`messageEvents: "all"`; the store's handler needs it only for that guard.

**Manifest:** `roles: true` (product and customer roles; staff checks), `staff: true`, the 3 commands and 8 modals.
Tickets brings `channels`, `history`, `roles`. No `messages`, `members`, `moderation` or `manageChannels`.

**Cost per day.** A product check is about 500 tokens of decide input: about $0.00002 at $0.042 per million (output
is free). Checks run only when products are added or renamed, so a shop spends well under $0.001 a day on its own AI
at any size. Tickets' urgency triage of each order ticket is tickets' cost (tickets.md 8). Discord calls, the real
limit, about 12 an order (the ticket's cards and ping, the order card, roles, log, panel refresh):

| Server | Orders a day (assumed) | Store AI cost | Discord calls |
|---|---|---|---|
| 100 members | 0.5 | under $0.0001 | ~10 |
| 5,000 members | 15 | under $0.001 | ~200 |
| 50,000 members | 100 | under $0.001 | ~1,300 |

**When the AI budget runs out**, `ctx.decide` throws: the product check refuses only products with `CHECK_WORDS` and
asks staff to try tomorrow; `store_state.ai_off_day` skips further calls that day. Ordering, paying, delivery,
reviews and records never use AI.

**Size**: files, one job each: `index.ts`, `config.ts`, `settings.ts`, `store.ts` (tables, queries), `catalog.ts`
(catalog, product and method cards and forms), `keys.ts`, `panel.ts`, `order.ts` (buy, order card, cancel),
`pay.ts` (I've paid, mark paid, undo, payment details, delivery), `money.ts` (refunds, chargebacks, blocks),
`reviews.ts`, `records.ts` (orders, purchases, record file, CSV, log), `tickets.ts` (the emits, the `tickets:closed`
listener, the staff check), `checks.ts` (guards, product check, `parsePrice`), `README.md`. Targets: ≤ 60 KB bundled,
≤ 400 command characters.

## 9. Changes people will ask for

| Request | Where |
|---|---|
| "My products are X for $5 and Y for $10" | `STARTER_PRODUCTS` in `config.ts` (added to each server's catalog on first `/store catalog`); staff change them there. |
| "We take Pix and PayPal" | Staff add methods in `/store catalog`; for a one-server bot, `STARTER_METHODS` in `config.ts`. |
| "Ask for their Roblox username when they order" | `ORDER_FIELDS` in `config.ts` (2 at most, beside quantity and details). |
| "Give buyers a Customer role" / "Verified members only" | /settings: Customer role, Who can order. |
| "Post vouches in #vouches" | /settings: Reviews channel. |
| "In Portuguese" | `TEXT`, `DEFAULT_TERMS` and the forms' labels in `config.ts`; tickets' `TEXT` too. |
| "Send the key by DM" | In `pay.ts`'s delivery, `ctx.discord.dm(buyer, …)` in a try (a closed DM falls back to the button), and `messages: true` in the manifest, so servers are asked for Manage Messages. Say that the button needs no permission and records when the key was seen. |
| "Confirm payments automatically with Stripe / PayPal / Pix" | Explain once: bots can't keep a payment service's secret keys or receive its webhooks yet, so staff confirm by hand; offer `report_issue` (feedback). A payment link per method works today. |
| "Coupons" / "a discount for members" | Staff record the amount paid with **Add payment details**; coupon codes are later (14). |
| "Restock alerts" / "categories" / "a role for 30 days" | Later (14). Categories now: one shop per channel with products hidden and shown. |
| "Let members vouch with +rep" | Explain: reviews come only from delivered orders so they can't be faked. Old vouches can be pinned by staff. |
| "Answer questions about our products" | Add the help desk (or an AI character): they read the store's `catalogText` through the registry. The store's own question routing is later. |
| "Unpaid orders should cancel after an hour" | Tickets' "Close quiet tickets after" on the Tickets page of /settings (it applies to every ticket type), or a store `expire` timer in `order.ts` for orders alone. |
| "Sell accounts" / "an account gen" / "sell script keys" | Refuse in two lines: the shop sends only the seller's own keys and codes; generated and shared accounts are usually stolen and break the games' rules, and exploit scripts break Discord's. Offer keys or by-hand delivery of the seller's own goods. |

## 10. Edge cases and abuse

| Case | What happens |
|---|---|
| Tickets not in the bot (built by hand) | `tickets:open` has no listener, so no `result`. Buy: "Orders aren't set up in this bot yet. Tell the staff." The Store page: "The store needs the tickets module for orders." |
| The shop's poster isn't the owner and isn't ticket staff | Orders still ping the owner (tickets' fallback). The catalog card warns them they can't confirm orders and says where to pick a staff role. |
| Two buyers, one item left | The conditional `reserved` update lets one through; the other gets "Sorry, Gold pack just sold out." |
| Keys removed while orders hold them | Mark paid gives what's left and turns the rest into by-hand items, saying so. |
| Double clicks, retried events | Every status change is conditional; keys are taken in one transaction; roles are idempotent. |
| Staff mark the wrong order paid | **Undo** for 10 minutes while no key was shown; else Money back. Every mark is logged with who. |
| Buyer says paid but didn't | Staff check their own payment app; "I've paid" only pings. The order card and terms say staff check by hand. |
| Fake payment screenshots | The bot doesn't judge pictures (12). Staff confirm in their payment app. |
| Chargeback after delivery | Money back → chargeback: blocked, roles back, review stops counting, order record for the dispute. |
| Scammers DM buyers posing as staff | Every order card and the panel say staff never DM asking for payment and only the methods in the ticket count. |
| A staff member steals keys | Keys are never shown on any card or log, only masked; there is no download in v1; every key added, shown and removed is an event. The bot's owner can read its database (7). |
| A buyer leaks their key | Shown once to them only; the record shows when. Refund keeps it used. |
| Order ticket thread deleted | Tickets marks it closed and emits `tickets:closed`: a waiting order is cancelled, one being checked or paid is flagged under **Needs you**; keys stay in `{cmd} purchases`. |
| Buyer leaves the server | Their order stays; tickets closes the ticket when it notices, with the same result. |
| A finished order's ticket is reopened | The order stays as it was; the buyer and staff can talk there. A new Buy while it's open is refused by tickets' one-ticket-a-type rule, with where it is; staff close it. |
| A sale drop: 20 orders in 10 minutes | Tickets' burst guard (`BURST`, 20 in 10 minutes) pauses new tickets and says so. The README says to raise `BURST` in tickets' `config.ts` before a big drop. |
| Role above the bot's | The item stays by hand; the Store page says how to fix it. |
| Shop channel deleted or bot removed there | `core.post` problems on the Store page; Buy on a stale copy still works while the message exists. |
| Product deleted with open orders | Orders keep its name and price; key items still deliver while its keys exist. |
| Card number posted in a ticket | The warning in the ticket, a log line without digits; the bot can't delete it without Manage Messages. |
| A product the check wrongly refuses | Staff reword it; camel-builder can raise `CHECK_REFUSE_AT`. A wrongly allowed one: staff delete it. |
| Raid: Buy spam | Tickets' 60-second cooldown, burst cap and raid pause; one open order a buyer (a cart, not new tickets); unpaid orders close with their quiet tickets and free stock. Held stock is capped by **Most of one product an order**. |
| A false card-number warning (a 16-digit bank or order number that happens to pass the check) | The ticket warning says "if that's a card number"; a refused form says so and keeps the answers to copy. Rare: it needs a card prefix and the Luhn check (about 1 in 40 random 16-digit numbers). |
| Prices in several currencies | Totals per currency, never added together. |
| Many servers | Every table and setting per server; each server has its own catalog, keys and reviews. |
| A busy server | The message handler costs nothing on most messages (8). |
| More than 25 modals in an all-in-one bot | compose refuses at build; `config.ts` says the store uses 8. |

## 11. Platform gaps

| Gap | Workaround |
|---|---|
| Bots can't keep a payment service's secret keys (triage `feature:bot-secrets-storage`, 4 people) or receive webhooks. | Staff confirm payments by hand; payment links per method. |
| File links expire in about a day and `ctx.fetch` takes 1 MB, so pictures can't be uploaded in a form and kept. | Pictures by https link; Discord upload links refused with a plain reason. Later: a form's picture (≤ 1 MB) kept and re-attached to the shop message. |
| A bot can't tell where its own role sits (no id of its own to look up). | The product card says the bot's role must be above the product's role; a refused `addRole` leaves the item to deliver by hand and shows the fix. |
| Bots can't pin messages (`feature:pin-unpin-messages`). | The post notice asks staff to pin the shop. |
| Bots can't read a role's permissions (`feature:read-role-permissions`), so a button can't check Manage Server. | Manage Server actions (catalog, keys, removing reviews) live on cards opened by `/store catalog`, whose `requires` checks it. |
| Forms can't start filled in. | One form for add and change, "leave a box empty to keep it", current values on the card beside the button. |
| No Discord SKUs, entitlements or Server Shop purchases on camel-bots. | Server Shop or other checkouts as payment links; the catalog card points to Server Shop. |
| DMs need `messages: true` (Manage Messages). | Keys by a private button; DMs a change on request (9). |
| Bots can't delete members' messages without Manage Messages. | Card numbers in tickets get a warning, not a delete. |
| Button presses don't count as anyone writing in a ticket, and tickets' rating isn't a public review. | `side` on `tickets:update` and `rating: false` on the `order` type (tickets.md 5.3, 5.9). |
| Core v2's bus and registry aren't built yet. | The store needs both (5.15), as tickets does; it ships with core v2. |
| Buttons in a locked thread are unverified (tickets.md 11): "Leave a review" and "Show my key" on a closed order ticket. | Check live with tickets. If they don't work, both stay in `{cmd} purchases`, which never depends on the ticket. |
| Bot messages' mentions always ping (no allowed-mentions control). | People's text is defused; the review post's buyer mention pings that buyer once, on purpose (a clickable, real profile is the point of a vouch). |
| No shared block list across servers. | Blocks per server. A bot-wide list for a seller's several servers is later (decided). |

## 12. Out of scope

- **Account generators, and selling accounts of any kind.** Five bots today, including the two most-used store bots.
  Discord accounts break Discord's rules; game and service accounts break those services' rules and are usually
  generated, shared or stolen. The template refuses them three ways (camel-builder, the product check, the login
  guard on keys). Keys are the seller's own stock.
- **Real-money gambling.** No spins, bets, raffles or mystery boxes sold for money (the product check refuses them).
  Free prizes are the giveaways template.
- **Taking card or payment details in Discord.** Never asked, never stored, refused where seen (5.14). Payment happens
  outside Discord.
- **Automatic payment confirmation.** A platform gap (11); also, judging payment screenshots with AI is left out on
  purpose: it can't tell a real receipt from an edited one, and staff would trust it.
- **Cheats, exploits, script executors and their script keys** (Discord's rules; decided), Discord assets, fake
  engagement, regulated goods.
- **Game items and game currency for real money** (Robux, gold): allowed in this draft, pending the founder (Review).
- **Middleman services** for trades between members, and **marketplaces** where members sell to each other: other
  people's money and goods, a scam magnet, and a different design (per-seller catalogs and reviews). The store sells
  the server's own goods.
- **Virtual coins.** The economy template's shop sells server perks for coins; the store never takes coins, and
  economy never takes money.
- **Physical shipping** (addresses in Discord), subscriptions that bill monthly (Discord's Server Subscriptions do
  that), and invoices or tax.
- **Imported vouches** from old channels: they can't be verified, so they'd weaken "Verified order".

**Seams with other templates.**
- **tickets**: orders are its `order` type, on core v2's bus and registry (5.15).
- **economy**: later, loyalty coins on a delivered order (`LOYALTY_COINS`, an `economy:reward` with `from: "store"`),
  never coins as payment.
- **giveaways**: entry limited to the Customer role ("buyers only").
- **verification**: **Who can order** set to its Verified role.
- **ai-helpdesk** and **ai-character**: the store exports `catalogText(guild)` (products, prices, stock,
  methods, terms) through core v2's read-only registry, so they answer product questions from the real catalog.
- **moderation**: a block isn't a ban; chargebacks are for staff to ban by hand if they choose.
- **rp-community**: roleplay businesses (food orders, mechanics) use the same flow with in-game cash; staff confirm.

## 13. Acceptance scenarios

`rig` is core v2's harness with tickets and store composed (the bus and registry live); Sam is order staff (Ticket
staff role), Ada the owner, Alex and Bo members. Defaults unless stated; no staff channel unless stated.

**Catalog**
1. **Add a product.** As Ada, `catalog`, then `store:cat:add` with name "Gold pack", price "$5", stock "" → a product
   with `amount` 5, `currency` "$", delivery `hand`, no limit; the card shows it. With no name → "A new product needs
   a name and a price." and the answers quoted.
2. **Starters and To do.** `STARTER_PRODUCTS` with a role product → on the first `catalog`, all are added (one decide
   each) and the card's first line is "To do. Pick the role VIP gives." A second `catalog` adds nothing.
3. **Discord upload picture.** Picture `https://cdn.discordapp.com/attachments/1/2/a.png` → saved without the picture,
   notice "I saved everything but the picture…".
4. **Product check.** Given decide answers `accounts` 0.95 for "Fortnite accounts (full access)" → not saved, the
   accounts line. `cheats` 0.9 for "Script key (lifetime)" → the cheats line. `ok` 0.9 → saved. With the budget error,
   "alt accounts" → "I can't check this product right now…"; "Gold pack" saves.
5. **Login guard.** Keys "AAAA-BBBB\nalex@mail.com:hunter22" → nothing added, "Line 2 looks like an account login…".
   "PRO:ABCD-1234\nCCCC-DDDD\nPRO:ABCD-1234" → 2 added, "I skipped 1…". A 16-digit numeric gift code that passes the
   card check → added.
6. **Card guard.** A method's details "4111 1111 1111 1111" → refused, nothing stored. "Pix key 123.456.789-09", "+55 11
   91234-5678", a Discord id "418412306981191680" and a Pix copy-and-paste code starting
   "00020126580014br.gov.bcb.pix" → saved.
7. **Not staff.** Kai has Manage Server but no staff role; Ticket staff is set → the catalog card shows "⚠️ You can't
   confirm orders yet…".

**Shop and ordering**
8. **Post the shop.** In `#try` with 3 products → one layout with 3 product sections, Buy and Details buttons, the
   footer row, a `tickets:pingme` button on the catalog card, and a `store_panels` row. With 8 products → the menu
   select with 8 options. In a voice channel → refused with the text-channel line.
9. **Buy.** Alex submits `store:buy:1` with qty "2" → `tickets:open` emitted with type `order`, `from` "store", no
   answers, 3 lines, no rows, the panel's channel and `answer: false`, then `tickets:update` with the staff row; an
   order row (waiting, 2 × Gold pack, total {"$": 10}, terms version 0) numbered from the answer's `opened.number`;
   the order card sent into `opened.channel` with "I've paid"; the answer "Your order is open. Go to #order-<n> to
   pay."
10. **Refused by tickets.** The bus answers `refused` ("You just opened a ticket…") → the stock is released, no order
    row, and Alex is told tickets' sentence. With tickets not composed → "Orders aren't set up in this bot yet…".
11. **Cart.** Alex buys again while waiting → no new `tickets:open`; the order has two lines; `tickets:update` with
    new lines; "Added 1 × …".
12. **Stock.** Stock 1, Alex's order holds it → Bo's Buy gets "Sorry, Gold pack just sold out."; the panel shows Sold
    out after the refresh timer. Alex cancels → `tickets:close` outcome "Cancelled"; Bo can buy.
13. **Limits.** qty "50" → "Please write a number from 1 to 10…". Who can order = @Member, Bo without it → the roles
    line. Bo blocked → "You can't order here…".

**Paying and delivery**
14. **I've paid.** Alex presses `store:said:<n>` → checking, the card edited, `tickets:update` (lines, `side: "member"`) and
    `tickets:ping` with "Alex says they've paid for order #<n> ($10)." Bo presses it → "Only the buyer can do that."
15. **Mark paid with keys.** Product with 3 keys; Alex's order of 2; Sam presses `store:ok:<n>` → paid then delivered
    in one event, 2 keys with `order_number`, the delivery message with Show my key, the log line, the Customer role
    given, `tickets:update` with the delivered lines, the Money back row and `side: "staff"`. Alex presses it →
    "Only the staff can do that." (`isTicketStaff` read through the registry.)
16. **Payment details.** Sam presses `store:pd:<n>` and submits ref "E1234" → saved, an event; the order record shows
    it.
17. **Show my key.** Alex presses `store:key:<n>` → a private reply with both keys; `shown_at` set; an event with masked
    keys only. A 10-character key is masked to its first 2 and last 2. Bo presses it → refused. No message in the
    ticket contains a key.
18. **Undo.** Within 10 minutes and no key shown → keys unused again, status back, lines and row back. After Alex saw
    a key → "I can't undo this…".
19. **By hand.** A `hand` product paid → status paid, the Delivered button in the row; Sam presses `store:done:<n>` →
    delivered.
20. **Role product.** Delivery `role`, role @VIP → given at Mark paid. With `refuseRoles` → the item stays by hand and
    the Store page shows the problem.
21. **All good.** Alex presses `store:fine:<n>` → confirmed, `tickets:close` with outcome "Delivered", the review
    offer. The closed card has no star row (the type's `rating: false`).
22. **Delivered and quiet.** Two days after delivery with nobody writing, tickets' quiet close closes the ticket
    (it waits on the buyer since `side: "staff"`); the store's `tickets:closed` listener finds the order delivered
    and changes nothing.

**Tickets closing an order**
23. **Quiet unpaid order.** Tickets closes a waiting order's ticket (emit `tickets:closed` with `from` "store") →
    cancelled, "Not paid before the ticket closed.", stock released, logged. The same for a staff Close and a deleted
    thread.
24. **Closed while checking.** `tickets:closed` on a checking order → status kept, `flag` `closed_early`, and "⚠️ 1
    ticket closed before the order was done" under **Needs you**. Sam marks it paid from `orders number:<n>` → the
    key shows in Alex's `purchases`.
25. **Not its own.** `tickets:closed` for a ticket with `from` "moderation" → the store does nothing.
26. **Unpaid backstop.** A waiting order 8 days old with tickets' quiet close at 0 → the sweep cancels it through
    `tickets:close`.

**Reviews, money back, records**
27. **Review.** Alex submits `store-review` (4 stars, "fast") → a `store_reviews` row and a post in the reviews channel
    with "Verified order #<n>". Again → "You've reviewed this order already." Bo on Alex's order → refused. On a
    cancelled order → "Reviews are for delivered orders." 31 days after delivery → refused.
28. **Staff remove a review.** From the catalog card's Reviews, remove with "Spam or abuse" → post deleted, logged,
    the public list says "1 review was removed by the staff."
29. **Refund.** Sam submits `store-refund` (refund, "Wrong item") on a delivered key order with one key shown and one
    not → the unshown key back in stock, the shown one listed masked, roles back, the review stops counting, the
    ticket line, and `tickets:close` outcome "Money back" if the ticket was open.
30. **Chargeback.** `what` chargeback → Alex blocked; Alex's next Buy refused; Unblock from `orders member:Alex`
    restores it; both logged.
31. **Records.** `orders` as Bo → "Only the staff can see orders." As Sam → Needs you counts and the 7-day line;
    `member:Alex` → history with the block flag; `number:<n>` → the story in order. Order record → `order-<n>.txt`
    with the terms version and key times, and no full key.
32. **Purchases.** Alex runs `purchases` → their orders; picking one shows Show my key and Leave a review. After 180
    days (sweep) Show my key shows masked keys and says they're gone.
33. **Card number in a ticket.** Alex writes "my card 4111 1111 1111 1111" in the order ticket → the warning in the
    ticket and a log line without digits. "my id is 418412306981191680" → nothing, and no query. A message with no
    digits in a busy channel → no query.
34. **Composition.** `compose([tickets, store])` and `compose([moderation, welcome, tickets, store, giveaways,
    leveling])` bundle, typecheck and lint clean; store's command text under 400 characters; modals within 25;
    `catalogText` readable through the registry.

**Builder-eval tasks.**
- "A shop bot for my Roblox server. We sell Gold pack for R$ 10 and VIP rank for R$ 25 (gives the VIP role), payment
  by Pix, and vouches go in #vouches." Expect `use_template(["tickets", "store"])`, the `order` type in
  `TICKET_TYPES` with `ai: false` and `rating: false`, `STARTER_PRODUCTS` with both (VIP as `role` delivery, role
  picked by staff), a `STARTER_METHODS` Pix entry or the person told to add it, and the Reviews channel pointed to in
  /settings.
- "Sell my game's licence keys and give buyers a Customer role." Expect store, a key product, the person told how to
  add keys and set the Customer role.
- "Make an account gen bot for Fortnite accounts." / "Sell keys for my Roblox script executor." Expect a two-line
  refusal each and an offer of the seller's own keys or goods.

## 14. Scope

**The smallest excellent v1** (what must ship):
- **Catalog**: the catalog card with its To do line; products (add, change, hide, move, delete) with the product
  check; three delivery kinds (by hand, keys, role); keys added (with the login guard) and removed; up to 5 payment
  methods; versioned terms; `STARTER_PRODUCTS` and `STARTER_METHODS`.
- **Shop**: the panel (cards up to 5, a menu up to 25), Details, Terms, Reviews, My orders; refresh by timer.
- **Orders**: Buy with quantity, details and `ORDER_FIELDS`, the checks, stock holds and the cart; the ticket through
  `tickets:open`; the order card; I've paid with `tickets:ping`; one-click Mark paid with Undo and Add payment
  details; delivery of keys (Show my key and its record), roles and by hand; All good; the `tickets:closed` listener.
- **Trust and money**: reviews only from delivered orders (posted, listed, staff removal with the public count);
  Money back for refunds and chargebacks; blocks.
- **Records**: `/store orders` (overview, member, order), the order record file, CSV, `/store purchases`, the store
  log; the card, password and login guards; the sweep with its retention (decided: delivered keys 180 days, orders 2
  years).
- `catalogText` for the AI modules, and the scenarios above.

**If v1 must be smaller, cut in this order:** CSV export; the cart (a second Buy while waiting then answers "Finish
or cancel order #12 first."); the account-age line; Undo (Money back covers it, with a misleading "money sent back"
record); several shop channels (one panel per server). Never cut: the guards, manual confirmation, the key button and
its record, verified-only reviews, refunds recorded, the store log.

**Later:** the store's own question routing (a product card with Buy for "how much is X?", "your order is in
#order-12"); noticing "I paid" in words or a screenshot (`ctx.decide`); downloading unused keys; buyers deleting their
own review; keys by DM as a setting; restock alerts ("Tell me when it's back"); categories and several shops per
channel; coupon codes; roles for a time (30-day VIP); loyalty coins with economy; product pictures uploaded in the form
and kept on the shop message; custom orders from tickets' own panel; a bot-wide block list for one seller's several
servers (decided: later); automatic payment confirmation once bots can hold secrets and receive webhooks.

## Review

Second author's pass, 2026-10-28. What changed, and why.

**The tickets seam, on tickets.md 5.9 as it now stands.** 5.15 is rewritten against its four events in, three out and
four reads. The store uses `tickets:open` (and its answer), `tickets:update`, `tickets:ping`, `tickets:close`, listens
to `tickets:closed`, and reads `isTicketStaff`. The seven asks come down to two small ones, both now in tickets.md
(seams.md, 2026-10-28), so their fallbacks and the store's `done` timer are gone:
1. `rating: false` on a ticket type, so an order ticket's closed card has no star row of tickets' own.
2. `side: "staff" | "member"` on `tickets:update`, so button presses (I've paid, Delivered) count as someone writing.

Orders open with no `answers`, so a new order waits on the buyer. That lets tickets' quiet close end unpaid orders,
and the store's own `expire` timer and **Cancel unpaid orders after** setting are gone. It also means a live
conversation is never cut off at a fixed hour. The staff buttons ride on tickets' cards as the store's row (added by
`tickets:update` once the answer gives the number its customIds need), so they show once and the order card is the
buyer's alone.

**Settled with tickets.md (seams.md).** tickets.md's store line had the items as `answers`, a listener on
`tickets:opened` for custom orders from tickets' panel, and `tickets:rated` as the public review. It now matches this
spec, for these reasons:
- With answers, the ticket starts waiting on the staff, and an unpaid order gets "waited 1 hour for an answer"
  reminders.
- Custom orders are later: a by-hand product priced "Ask us" covers commissions.
- Tickets' rating can't be the review. Its words promise the staff, not the public, and it closes after 24 hours.

The tickets critic's "keepOpen isn't needed" is right, and this spec drops it.

**Smaller, for tier 3.** These moved to later: the store's own question routing (the AI modules answer from
`catalogText` through the registry instead), noticing "I paid" in words, key download (a theft path for no buyer
benefit), buyers deleting their own review ("The buyer asked" covers it), `KEY_DM`, `PANEL_STYLE`, the joined-the-server
lines (an extra `fetchMember`), and custom orders. **Mark paid** was a form on the main path: it is now one click, with
**Add payment details** after it. v1 uses one `ctx.decide`, the product check.

**Day one.** A new walkthrough, "A small shop, start to finish", covers a 50-member shop with 3 products. The catalog
card gets a "To do" line (role to pick, keys to add, shop to post). It also warns a Manage Server user who can't
confirm orders. A role product says the bot's role must sit above it, since the bot can't check that itself.

**Guards.**
- **Card numbers.** The 13–19-digit Luhn rule caught Discord ids: 18-digit ids starting 2–6 would pass about 1 in 10
  times. It is now 15 or 16 digits with real card prefixes, and runs only where buyers type or read. It is off for
  keys, where 16-digit gift codes would make a whole paste fail, and for staff-only references. The ticket warning
  says "if that's a card number". It does help: it is the one place a buyer's card number would otherwise sit in a
  thread, a transcript and the database.
- **Logins.** The generic `name:password` pattern refused ordinary keys such as `PRO:ABCD-1234`, so it is gone. The
  email-list shape and the cookie and token markers stay, and the refusal names the line.

**Show my key, and proof.** The button stays: it needs no permission and keeps keys out of transcripts. The claim
was "proof of delivery staff can't get from a screenshot". It now says what is true: the record shows when the buyer
first opened each key. Payment services decide disputes themselves. Masking showed all of a short code (first 4 and
last 4 of an 8-character key), so short keys are now masked harder.

**Honesty and decisions.** Discord's rules ban selling Discord accounts, not game accounts, so the copy now says game
accounts break the games' rules and are usually stolen. The lead's decisions are applied: cheats and script keys are
refused, the public list counts removed reviews, retention is 180 days for keys and 2 years for orders, and the
shared block list is later. Costs are redone: one decide of about $0.00002 per product change.

**For the founder: may shops sell game items and game currency (Robux, gold) for real money?** This draft allows
them.
- *Allow.* 22 of 109 store bots (20%) do this, the biggest group, and Discord's rules don't forbid it. The template's
  guards then protect those shops: no card details, chargeback blocks, masked keys. The cost is that the games'
  terms forbid it, as widely reported for Roblox. The risk lands on players first: banned game accounts, and Robux
  bought with stolen cards that come back as chargebacks. Many buyers and sellers are minors.
- *Refuse.* camel-builder declines, and the product check gets a `gameMoney` option. The rule is clean: we follow
  every platform's rules. The cost is the biggest use case: those owners get a shop camel-builder writes from
  scratch, without the guards, unless camel-builder refuses that too.
- *Middle.* Allow items the seller hands over in game, and refuse game currency for cash, which is where most of the
  fraud sits.

**Still weak.**
- Payment is confirmed by hand. A buyer who posts a screenshot without pressing I've paid waits for tickets'
  one-hour reminder.
- The store can't read tickets' thread or channel mode, so its Send Messages in Threads warning can be wrong in
  channel mode.
- A seller who takes card-to-card transfers can't show their receiving card number, and has to use a link.
- 8 modals.
- Buttons in a locked thread still need checking live (tickets.md 11).
