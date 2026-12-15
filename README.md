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
- **Offline:** the sync box in the header shows "All saved", "Sending…", or "No signal · N waiting". If a queued move can't be applied (for example someone else filled that dock first) you get a message and the board shows where the container really is.
- **View-only staff** can see everything but can't move anything.
- **Containers sheet** (Key & filters > Sheet): a manager pastes the OneDrive share link to the CONTAINERS 2026 workbook (set to "Anyone with the link can view"). While the board is open it re-reads the sheet every 10 minutes; the panel shows when it last read it and any problem. You can also upload the file by hand. Each read:
  - adds new open containers (STATUS not COMPLETE),
  - keeps ETA, shipping line and customer in step with the sheet,
  - moves containers along On Vessel → MIT → To place as the sheet's dates fill in,
  - never moves a container staff have already put in the yard, never removes anything, and won't re-add a container that was gated out on the board for the same trip,
  - leaves out containers reused or dehired more than 2 weeks ago,
  - lists containers marked COMPLETE in the sheet that are still on the board, so staff can gate them out.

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
3. **Staff:** the first time the site opens with an empty database, it asks the first person (the manager) for their name and PIN. Managers then add, change and remove staff with the **Staff** button on the board. (`node scripts/set-pin.mjs "Name" 1234` also works from a computer.)
4. **Containers:** sign in and use **Update from containers sheet**, or from a computer: `node scripts/import-workbook.mjs "CONTAINERS 2026 SOMERTON.xlsx"` shows a preview (`import-output/preview.csv`). Add `--apply` to load them. Containers reused or dehired more than 2 weeks ago are left out. Containers already in the yard land in "To place" because the workbook doesn't say which bay; drag them into place on day one.
5. On the tablet, open the web address and use **Add to Home Screen** so it opens full screen.

## Changing the layout

Columns, slots, dock limits, colours and free days are all in `lib/config.ts`.

## How it's built

- Next.js (App Router) on Vercel. The browser only talks to this app's own API; the database key never leaves the server.
- Supabase Postgres. Every change goes through one database function (`apply_op`) so moves are all-or-nothing, a dock can't get two containers, and a move resent after a signal drop is only logged once.
- PINs are hashed (bcrypt). Five wrong PINs lock that name for 5 minutes. Sign-in lasts one 14-hour shift.
- Drag and drop: `@dnd-kit/core` with a short hold before dragging, so a normal swipe still scrolls.
- Offline: changes queue in the browser's storage and the last board is cached; a small service worker keeps the page opening with no signal.
