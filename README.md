# O'Brien Yard Board

Live container movement board for the Somerton yard. Staff sign in with their name and a 4-digit PIN, then **drag containers** between columns and slots. Every move is logged with who did it and when.

Built for a tablet out in the yard: landscape layout, big glove-friendly targets, a one-tap **Sunlight** mode (high contrast), and moves keep working with no signal. They're saved on the tablet and sent when signal comes back.

## What it does

- **Two boards:** Import/Export Containers and Interstate Containers (Interstate columns are placeholders until confirmed).
- **Drag and drop:** hold a container for a moment, then drag it to a slot. Docks take one container each. Every move shows an **Undo** button for a few seconds.
- **Gate in:** the `+ Gate in` button. New containers land in "To place", then get dragged to their spot (or pick the spot straight away).
- **Gate out:** drag a container onto "Drag here to gate out", or open it and tap Gate out. You're always asked to confirm.
- **Tap a container** for its details: customer (Mars/GEO), loading week colour, shipping line, ETA, free-day count (GEO 7, OOCL 28, others 21, from ETA), days at export after reuse, and its full movement history.
- **Movement log** under the board, filterable by container, customer or person.
- **Key & filters:** turn loading colours off, hide customers, hide columns. Remembered on each device.
- **Change log** (dock app): every change, with who, when, and what it was before. Supervisors see changes to bookings. Super users also see operators, the Settings lists, users, tablets, TVs, booking links and email settings. Kept for good in `dock_log`.
- **Offline:** the sync box in the header shows "All saved", "Sending…", or "No signal · N waiting". If a queued move can't be applied (for example someone else filled that dock first) you get a message and the board shows where the container really is.
- **View-only staff** can see everything but can't move anything.
- **Containers sheet** (Key & filters > Sheet): a manager pastes the OneDrive share link to the CONTAINERS 2026 workbook (set to "Anyone with the link can view"). While the board is open it re-reads the sheet every 10 minutes; the panel shows when it last read it and any problem. You can also upload the file by hand. Each read:
  - adds new open containers (STATUS not COMPLETE),
  - keeps ETA, shipping line and customer in step with the sheet,
  - moves containers along On Vessel → MIT → To place as the sheet's dates fill in,
  - never moves a container staff have already put in the yard, never removes anything, and won't re-add a container that was gated out on the board for the same trip,
  - leaves out containers reused or dehired more than 2 weeks ago,
  - lists containers marked COMPLETE in the sheet that are still on the board, so staff can gate them out.

## Dock settings pages

In the dock app, **Settings > Operators, carriers & users** opens out into one page per section. Each has its own address: `/dock#docks/` then `operators`, `lists`, `site`, `fleet`, `links`, `device`, `users`, `mail` or `inducted`. Plain `/dock#docks` lists them all. To add a section, add a line to `SECS` in `public/dock/app.html`.

**Carriers & customers** has a row for each one: name, contact, email (several with commas) and phone. The names stay in `carriers` and `suppliers` in the lists, which everything else reads; the contact details sit beside them in `contacts`, by name. Requesters, forklift sign-ins and drivers are never sent the contact details.

## Warehouse booking emails (Dock bookings)

The .wms warehouse system emails `no-reply@dotwms.com` when a pick is booked and again when it's picked. The dock app reads those emails from a Gmail inbox (simplest, free) or a Microsoft 365 mailbox, and:

- **"Pack Job details" email** (attachment `Pack Job details.XLS`: Tenant, Order Slip #, Order Date, items, Delivery Address, Carrier): makes one **Load** booking per Order Slip #. The date on the end of the order number (`13791773 30-12`) is the dispatch date, the day the load is delivered. The loading date starts the same, for the office to change, and the time is left blank; the booking notes say so. Order Date is only the day the order was raised, so it's used as the booking date only when the order number has no date. Delivery address and items go in the notes.
- **"Pack Manifest With Source ULDs" email** (attachment `Pack Manifest <order>.xls`, one row per pallet): finds the booking with that order number, marks it **Picked** and sets the pallet count to the number of ULDs. If there's no booking yet, it makes one.
- Each booking remembers its .wms order number, so later emails find it even if the office changes the PO box. If the office made the Load itself, the first email with the same PO is matched to it: what the office entered stays, and the email only fills in blanks and adds its delivery address and items to the notes. The loading date doesn't have to be the dispatch date, but it can't be after it. A PO with a different dispatch date, or that fits two bookings equally, still makes a new booking, with a note naming the other one.
- A second Pack Job email for a booking that came from an email updates that booking (carrier…, but not the loading date) and says what changed in its history.
- **".wms Pick Started" email** (no attachment; subject `.wms Pick Started 13793846 29-12`, body `… this packjob has started picking by <name>`): finds the booking the same way and shows it as **Pick Started** until the Pack Manifest marks it picked, with who started it in the history. It never makes a booking, and changes nothing if the booking is already picked or loading. These emails are read whatever **Subject contains** says, as long as **Only emails from** is set.

It checks every 2 minutes while the dock app or yard board is open, and every 5 minutes around the clock from a Supabase timer: each production build sets up a `pg_cron` job (`dock-mail-check`) that calls `/api/dock/mail/cron` through `pg_net`, with a secret kept in the `settings` table (`cron_secret`). The build log says `migrate: inbox check every 5 minutes` when it's in place. Each check reads for up to about 30 seconds and saves how far it got after every email, so a big backlog, or a check the server stops, carries on at the next one. A check is cut off at 45 seconds, and the settings page then says which step it was stuck on (also in the Vercel log as `[dock mail]`). To stop the timer, run `select cron.unschedule('dock-mail-check');` in the Supabase SQL editor. Set the mailbox under **Operators, carriers & users > Warehouse booking emails**. The same panel lets you choose an attachment by hand to book it.

**Gmail inbox (no IT needed):** the app reads a Gmail address over IMAP with an app password. It only reads: nothing is marked read, moved or deleted.

1. Make a new Google account for the dock app, e.g. `barnwartha.dock.bookings@gmail.com`.
2. Turn on **2-Step Verification** for it (myaccount.google.com > Security). Google only allows app passwords once it's on.
3. Go to myaccount.google.com/apppasswords, make one called "Dock app" and copy the 16 letters.
4. In Vercel > Settings > Environment Variables add `GMAIL_APP_PASSWORD` (the 16 letters, spaces don't matter), then redeploy. For a Google Workspace address (not @gmail.com) also add `GMAIL_USER` with the address.
5. In the dock app, **Operators, carriers & users > Warehouse booking emails**: Mailbox to read = the Gmail address, Only emails from = `dotwms.com`, Subject contains = `Pack`, tick **Book new emails automatically**, Save, then **Check now**.
6. Get the .wms emails there: add the Gmail address to the .wms notification recipients, or in Outlook make a rule that **Redirects** them to it (Redirect keeps `no-reply@dotwms.com` as the sender; Forward makes it look like they came from you, so clear "Only emails from"). Microsoft 365 may block automatic sending to outside addresses until IT allows it.

The first check only looks at the last day of email, so turning it on doesn't book an old backlog.

**Emailing PDFs from the same Gmail:** once the app password is in, a booking has an **Email PDF** button (Supervisors and Super users). It makes the same PDF as Export as PDF, declarations included, and sends it from the Gmail account to the addresses typed in (up to 10). The default addresses are set in **Send PDFs to** on the same panel. Each send is written in the booking's history.

**File exports:** under **Operators, carriers & users > File exports** (Super users), laid out like .wms File Export Setup. Each export has a customer (or all), booking types (any number, or all), a file type, email addresses, day-of-week and day-of-month conditions, and the columns it includes. A file type is either the day's bookings at a set time, or one booking when something happens to it (booked, arrived, finished…). Before 12:00 a daily file covers the day before; from 12:00 it covers the same day. It can also be one of the job's documents as a PDF (load declarations, check sheet, driver declaration, Asahi and Nestle paperwork, load confirmation, receipt, all paperwork, full booking details). Those go out once per job, when the job is finished and everything on the document is signed; until then nothing is sent, and the log says what it's waiting for. The list and the rules are in `lib/dock-docs.ts`. The server draws them with the dock app's own code, taken out of `public/dock/app.html` when it runs (`lib/papers.ts`, `lib/papers-code.mjs`), so a form is only ever changed in one place. The build stops if a change there would break them. An export for one customer only ever has that customer's bookings. Emails come from the same mailbox as the carrier emails, with an Excel file attached. The 5-minute timer queues the daily files; booking emails go out about a minute after the change. The log under the table shows what was sent, what's waiting and what failed (booking emails are tried 5 times, daily files for about 8 hours). The code is `lib/dock-exports.ts`, `lib/dock-notify.ts` and `lib/day-report.ts`; the queue and log are the `dock_notify` table.

**Carrier receipts:** under **Operators, carriers & users > Carrier receipts** (Super users). When a truck has been loaded or unloaded, its carrier is emailed a one-page PDF receipt. Off until a carrier is turned on, and it goes to that carrier's email under Carriers & customers. It uses the file exports' queue and log (`dock_notify`, rule `receipt`), goes about 5 minutes after the job finishes, and once per finished job. If the mail server doesn't confirm a send, it isn't tried again by itself: the log says so and has a Send again button. A job that is reset and done again sends a new one. Notes and comments never go on it. The company details and disclaimers are edited on the same page. The code is `lib/carrier-receipt.ts`.

**Carrier booking links:** under **Operators, carriers & users > Carrier booking links**, a Super user makes a link (`/book/<code>`) to send to carriers. It opens a booking request form with no sign in. Requests come in as **Requested** and go through the same supervisor approval as any other. One link can be shared with every carrier (they type their company name), or a carrier can have their own (name filled in, and it lists the requests made with it). The page never gets anyone else's bookings, the bays or the customer list. Each link takes at most 20 requests an hour, and turning one off stops it straight away. If the carrier gives an email address, they're emailed that the request was received (from the dock app's Microsoft 365 mailbox if it has one, otherwise its Gmail account), and the booking's history says whether it went. If the email can't send, the request still comes through. Under **Your requests** the carrier sees each booking in full, a warning when the day or time was changed, and (once approved) the site address with a maps link, the arrival instructions typed in on the same settings panel, and the site rules. The code is `lib/carrier-links.ts`, `lib/carrier-mail.ts` and `app/api/dock/book`.

**Microsoft 365 mailbox (IT, once):** don't add Mail.Read to the app in Entra (that opens every mailbox). Instead, in Exchange Online PowerShell, give the app Mail.Read on just the one mailbox (RBAC for Applications):

```powershell
New-ServicePrincipal -AppId <MS_CLIENT_ID> -ObjectId <Enterprise app Object ID> -DisplayName "O'Brien Yard Board"
New-ManagementScope -Name "Dock bookings mailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'bookings@obrientransport.com.au'"
New-ManagementRoleAssignment -App <MS_CLIENT_ID> -Role "Application Mail.Read" -CustomResourceScope "Dock bookings mailbox"
Test-ServicePrincipalAuthorization -Identity <MS_CLIENT_ID> -Resource bookings@obrientransport.com.au
```

**Without IT (a helper on a computer):** set `DOCK_IMPORT_TOKEN` in Vercel (any long random string). Anything on a computer that can read the emails, such as a Claude Desktop scheduled task using Outlook, can then send the attachments in:

```
curl -H "Authorization: Bearer <DOCK_IMPORT_TOKEN>" -F "file=@Pack Job details.XLS" -F "subject=<email subject>" https://<site>/api/dock/mail/import
```

Sending the same file twice changes nothing.

## Driver check-in tablet

For the check-in office, open `/checkin/tablet` on the tablet and use **Add to Home Screen**. It's the drivers' check-in page, bigger, with no menu and no sign in. It keeps the screen on, and it forgets each driver when they tap **Done** or leave it alone for a couple of minutes, so the next driver starts fresh.

Drivers fill in the **driver declaration** as part of checking in (sections A and B: their details and seven fitness questions) and again before they leave (section C: three load questions, section D: departure time and signature). Every inducted driver gets an induction number (IND-0001, IND-0002, …, in the order they were inducted; drivers inducted before this got theirs the first time the check-in page loads), and it fills in on the declaration by itself. Any "No" is shown in red to the driver and on the booking. The office signs section E on the booking, and the whole declaration goes into the booking's PDF.

## Bookings TV

`/tv` shows today's bookings on a wall TV: big text, nothing to tap or scroll, one screen of 9 bookings that never flips. Jobs still to do come first, and completed ones fill the room left, in grey. Anything that doesn't fit, and no-shows, are counted along the bottom. It updates every 20 seconds, moves on to the new day by itself, and picks up new releases of the app.

To connect a TV, open `/tv` on it (for example as the start address in Fully Kiosk Browser). It shows a 6-character code. A Super user types that code under **Settings > Operators, carriers & users > TV screens**. Nobody signs in on the TV. It only gets read access to today's list, without driver names, phone numbers, licences, truck regos or notes. Trailer numbers do show, as typed in the Trailer box on the booking or given by the driver at check-in: both on a B-double (a pair of fleet numbers as 102/103), and from and to on a cross-dock. The forklift operator's name does show, or "Operator 5" when nobody is picked under that operator on the Dock timeline. **Disconnect** on the same page cuts a TV off within about 30 seconds. A TV stays connected unless its browser data is cleared or it isn't used for about a year.

The statuses are worked out in `lib/tv.ts` the same way as `nowSt()` in `public/dock/app.html`, and the forklift names the same way as `fkNames()`. Change them together.

**After loading:** a driver ticks the after-loading questions up front at check-in and undertakes to come back if anything isn't right. They can still find the booking and change that answer after the load is Completed, until they sign off. Nothing else on a finished booking can be changed from there.

**Nestle loads** (a Load whose customer has "Nestle" in it) keep the same screens with Nestle's questions: the 7 driver checks from the Chain of Responsibility sheet plus initials, a tick box accepting the load, and three extra lines on the forklift check sheet. On the booking, **Nestle paperwork** takes the PDF Nestle sends. When that PDF is emailed to the dock bookings mailbox it goes on by itself (`lib/nestle-mail.ts`): every PDF in the inbox is read, whoever sent it, and one with Nestle's forms goes on the Load whose PO has the same shipment number. Several PDFs for one load are kept together. Anything unclear (no number, two loads in one PDF, no booking yet, or a different copy of pages already there) waits at the top of Bookings for the office to place; paperwork that beat its booking goes on once the booking exists. The first check looks back 7 days. PDFs over 8 MB can't be kept. A scan with no readable text waits for the office too. The app reads the shipment number and checks it against the PO, and fills in the load header, CHEP docket and consignment note as each part is known. The driver's name comes from the booking until they sign Nestle's declaration; their signature only ever comes from that one. Nothing is filled in if the shipment is different, and the driver's signature is left off if they came back and answered No. The page reading is in `lib/nestle.ts`; the box positions are `NESBOX` in `public/dock/app.html`, measured on a sample and adjusted for how each scan sits. On the consignment note the truck and driver lines move with the wrapped text above them, so their labels are found on each page, and nothing is printed there if they can't be. Someone in the office signs as the checker on the booking (**Checker's sign-off**), at any time, and it prints in the Checkers Signature boxes. `public/dock/pdf-lib.min.js` is pdf-lib 1.17.1 (MIT).

## Archive of old dock bookings

Once a day (when the dock app is open, or when `/api/dock/mail/cron` runs), bookings dated more than 90 days ago move from the live list to the `dock_archive` table, so the dock app and the driver check-in pages stay quick as the years go by. Nothing is deleted. In Bookings, picking an old date, or searching with **All dates** on, shows archived bookings too, and they can still be opened, printed and changed. The cut-off is `ARCHIVE_DAYS` in `lib/dock.ts`.

- **Inspection sheets** (Forklift view): every unload, cross-dock and load is inspected on O'Brien's load declaration before work starts. Loads use an outbound wording of it (`TCDOUT` in `public/dock/app.html`). Loads whose customer has "Asahi" in it also get Asahi's Vehicle & Container Inspection Checklist, signed first; O'Brien's sheet is then saved as `ild` next to it. A signed inspection keeps the form and wording it was signed on. A non-Asahi load signed on Asahi's checklist before 29/12/2026 shows **Fill in the load declaration** on the booking (Supervisors and Super users) and on the finished job on the tablet: the new sheet is marked as filled in late, and the old checklist is kept as `vciWas`, out of the paperwork. If the office starts a job, the tablet still asks for the inspection first.
- **Going back a step** (Forklift view): the steps along the top of a job are buttons, so an operator can reopen an earlier step and come forward again. Nothing already entered is lost, the start times stay, and a signed inspection only changes when it's signed again. Each change goes in the booking's history.
- **Undo** (dock app): the Undo button on a booking first steps back through unsaved edits, then takes back the last saved change, newest first (up to 20, for 30 days). Only the fields that save changed go back, and only if nobody has changed them since, so a tablet's or another person's work is never wiped. It can't touch signed sheets, photos or documents, or unsend emails. Bookers can undo only their own changes. Each undo goes in the booking's history. After a delete, an Undo bar shows for 30 seconds. See `lib/dock-undo.ts`.
- **Live chat** (dock app): forklift operators get a **Chat to supervisor** button on every tablet screen. Every Supervisor and Super user sees the messages under **Forklift chat** and can answer. Messages typed with no signal wait on the tablet and send later. The box shows the last 14 days.
- **Seal numbers** (dock bookings, Loads only): one record per load, typed by the office on the booking or by forklift on the outbound check sheet or O'Brien's outbound declaration. Each box shows what's already there, the last change wins and History keeps the old numbers. Every PDF prints that record, and saved copies are made again when the office changes it (`sealsOf()` in `public/dock/app.html`).
- **Container unload** (dock bookings): a booking type of its own that works like an Unload, with a container number, seal number and shipping line (type it or pick one of the yard board's names). The numbers fill in O'Brien's inbound load declaration, and drivers can check in with the container number. The container number shows wherever other bookings show their PO, with the shipping line under it and the PO (if there is one) after it. The office can set its status to On dock, which stays until unloading starts or another status is picked. It isn't linked to the yard board.
- **Cross-dock unload** (dock bookings): works like an Unload. When it's completed (by the tablet, the office or the driver signing off) the server makes a Load for the same goods with no date. It waits under **All future jobs** as a "Cross-dock load" until someone gives it a date. It takes the customer, PO, pallet type, the pallets counted (or booked, if nobody counted) and the staging bay; the weight only if the count matches the booking. Carrier, truck, driver and destination start blank, and it can be saved without a carrier. Each booking links to the other. One unload only ever makes one load: if it's reset and counted again, the new count goes on the load while nobody has changed its pallets or started it. The office can also book a **Cross-dock load** itself, with or without a date (saved as a Load with `xd: true`); when an unload with the same PO is completed it links to that load and fills in only what's blank, instead of making another. A cross-dock load shows as **In staging bay** from when its unload is completed until something later happens to it (allocated, picked, arrived, started). The office can also pick or remove that status on the booking. It's a milestone (`staged`, worked out by `stagedAt`), not a saved status. The pair never show as possible duplicates, and warehouse (.wms) emails only ever match the load. See `lib/cross-dock.ts`. The older **Cross-dock** task is one trailer-to-trailer job and makes nothing.
- **Bay / dock** (dock bookings): an optional pick on every booking for the bay (A1 to C3) or dock (Dock 1 to 5) the truck goes to, separate from the operator and from the staging bays forklift picks. The names are edited under **Settings > Operators, carriers & users > Site, docks & staging bays**; until that list is first saved it shows A1 to C3, the docks saved on Operators, and Dock 2, 3 and 4. The old Bay 1 to 3 aren't offered, but a booking that already has one keeps it. Drivers are told to go to the booking's dock, or to the operator's saved name if no dock is picked. Two bookings on one dock at the same time get a warning, not a block.

## Roll-over of unfinished bookings

Once a day, just after midnight Sydney time (on the first refresh of the dock app, or when `/api/dock/mail/cron` runs), bookings from earlier days that were never started move to today. That covers Requested, Booked, Confirmed, Delayed, Arrived, On dock and With operator; In Progress, Completed, Cancelled and No-show stay where they are. A rolled booking keeps its number, time and operator, gets a ↷ mark beside its number in Bookings, a "Rolled from" note and a history line, and keeps rolling each day until someone works it. If its operator already has a booking at that time today, it goes to Unallocated instead. A recurring booking isn't rolled when its series already has a booking today, so the carrier never gets two. The first run only looks at yesterday; after that it covers every day since it last ran, up to 7 days back.

## Running it

```bash
npm install
npm run dev        # http://localhost:3000
```

With no database settings it runs in **demo mode**: sample containers from the mockup, every PIN is `1234`, and changes reset when the server restarts.

## Going live (Vercel + Supabase, Sydney)

1. **Supabase:** add it to the Vercel project with Vercel's Supabase integration (Sydney region). That sets the database settings for you, and every deploy sets up the tables automatically (`scripts/migrate.mjs`). Without the integration, run `supabase/schema.sql` in Supabase's SQL Editor and add the settings below.
2. **Vercel:** import this GitHub repo. Under Settings > Environment Variables add:
   - `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (Supabase > Project Settings > API)
   - `SESSION_SECRET` (optional): any long random string. If it's missing, one is derived from the service key.

   `vercel.json` already pins the server to Sydney (`syd1`).
3. **Staff:** the first time the site opens with an empty database, it asks the first person (the manager) for their name and PIN. Managers then add, change and remove staff with the **Staff** button on the board, or in the dock app under **Operators, carriers & users > Users and sign in**, where each person also gets a dock role (everyone lands in the dock app after signing in): **View only** (bookings and timeline, read only), **Booker** (makes and changes bookings; time changes go to a Supervisor), **Requester** (can't see bookings or the timeline; only sends booking requests with a preferred time for a Supervisor to approve), **Forklift view** (Forklift screen only), **Supervisor** (bookings, dock timeline and Forklift screen) or **Super user** (everything, and a Manager on the yard board). (`node scripts/set-pin.mjs "Name" 1234` also works from a computer.)

   **Signing in:** once a Super user has an email and password, only **Forklift view** users appear on the yard tablets' name + PIN screen. Everyone else signs in with their email and password. Authenticator-app codes are switched off. To turn them back on, set `LOGIN_APP_CODE=on` in Vercel; Super users then enter a 6-digit code from an authenticator app on their phone (the first time, they scan a QR code shown after their password). Another Super user can reset a lost phone with **Reset phone code** in the users list, or run `node scripts/reset-code.mjs "Name"`.
4. **Containers:** sign in and use **Update from containers sheet**, or from a computer: `node scripts/import-workbook.mjs "CONTAINERS 2026 SOMERTON.xlsx"` shows a preview (`import-output/preview.csv`). Add `--apply` to load them. Containers reused or dehired more than 2 weeks ago are left out. Containers already in the yard land in "To place" because the workbook doesn't say which bay; drag them into place on day one.
5. On each yard tablet, open the web address and use **Add to Home Screen** so it opens full screen. Then, once per tablet, open `/tablet` on it (or tap **Set up as a yard tablet** on its sign-in page). It shows a one-time code, which a Super user types on their own phone or computer under **Settings > Operators, carriers & users > Yard tablets**, with a name for the tablet. Nobody signs in as a Super user on the tablet. The code lasts 15 minutes. (A Super user who is signed in on the tablet can still tick **This is a yard tablet** under **This device** instead.) Forklift operators then sign in there with their user code and PIN. The tablet stays set up unless its browser data is cleared, the app is reinstalled, or nobody signs in with a PIN for about 13 months.

## Security log

Super users open **Settings › Security log** in the Dock bookings app (or go to `/security`). It lists sign-ins, wrong PINs and passwords, lock-outs, anything the server refused, deletes, booking changes, gate outs, staff changes and yard tablets set up or removed, with the person, device and IP address. Things that look wrong are flagged and stay under **To check** until someone marks them **Checked**:

- 3 wrong tries for one person in 15 minutes, 5 from one place, or wrong tries on 3 different names from one place
- a lock-out, or a PIN sign-in on a device that isn't a yard tablet
- a refused action (5 in 10 minutes is an alert), such as a Forklift sign-in reaching outside its bay
- a sign-in between 10pm and 5am Melbourne time, from outside Australia, or a Super user on a new computer
- 10 deletes, 60 booking changes or 15 gate outs by one person in 10 minutes
- Super user, password or email changes, staff removed, yard tablets set up or removed

Optional Vercel settings: `SECURITY_QUIET_HOURS` (default `22-5`, or `off`) and `SECURITY_COUNTRIES` (default `AU`). Rows are kept for 90 days.

## Changing the layout

Columns, slots, dock limits, colours and free days are all in `lib/config.ts`.

## How it's built

- Next.js (App Router) on Vercel. The browser only talks to this app's own API; the database key never leaves the server.
- Supabase Postgres. Every change goes through one database function (`apply_op`) so moves are all-or-nothing, a dock can't get two containers, and a move resent after a signal drop is only logged once.
- To keep Supabase's data use (egress) low, each server keeps the live dock bookings and the yard board in memory. Every read first asks Supabase what changed and fetches only that (`lib/dock-live.ts`, `getState` in `lib/store.ts`), so anything that writes to `dock_docs` or `containers` must set `updated_at`.
- PINs are hashed (bcrypt). Five wrong PINs lock that name for 5 minutes. Sign-in lasts one 14-hour shift.
- Drag and drop: `@dnd-kit/core` with a short hold before dragging, so a normal swipe still scrolls.
- Offline: changes queue in the browser's storage and the last board is cached; a small service worker keeps the page opening with no signal.
