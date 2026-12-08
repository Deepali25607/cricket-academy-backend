# Cover Drive — Cricket Academy API

Backend for the Cricket Academy Management & Player Performance Tracking app (BRD v1.0: Phases 1–3 plus the remaining Should-have requirements).
The React frontend lives in `../cricket_frontend`.

## Run it

Requires Node 22.5+ (uses the built-in `node:sqlite`, so there is no database to install).

```bash
# backend (port 5000)
cd cricket_backend
npm install
npm run dev          # first start creates data/academy.db and loads demo data

# frontend (port 5173, proxies /api and /media to the backend)
cd ../cricket_frontend
npm install
npm run dev
```

| Script         | What it does                                   |
| -------------- | ---------------------------------------------- |
| `npm run dev`  | API with auto-reload                           |
| `npm run seed` | Wipe all academies and reload the demo platform (3 academies) |
| `npm test`     | Scoring, face, calibration, TOTP (RFC 6238 vectors), message screening, backup/restore, permissions and multi-academy (tenancy, plans, subscription dates) tests |
| `npm run test:e2e` | End-to-end API suite (~80 tests: auth, role matrix, IDOR, academy isolation, plans and subscriptions, daily workflows, injection, media). Needs the API running with demo data (`E2E_BASE`, default `http://localhost:5000`); it refuses hosted URLs. Run `npm run seed` afterwards to remove the QA data it creates. |

Copy `.env.example` to `.env` and set a long random `AUTH_SECRET` and a 64-hex-character `FACE_KEY` before deploying anywhere.

With `NODE_ENV=production`:

- The API **refuses to start** unless `AUTH_SECRET` is at least 32 random characters (e.g. `openssl rand -hex 32`). Without it, anyone could forge a session.
- The demo academies (with the published password) are **not** loaded. Set `PLATFORM_ADMIN_EMAIL` / `PLATFORM_ADMIN_PASSWORD` and create academies from the console, or set `SEED_DEMO=1` for a demo deployment only.
- Set `TRUST_PROXY` to the number of proxies in front of the API (`1` on Render alone, `2` for Vercel → Render) so sign-in rate limits apply per visitor, not per proxy.

Changing or resetting a password ends every other session for that account.

### Demo accounts (password `Cricket@123`)

- **Super Admin (platform owner):** `superadmin@academy.test` opens the platform console.
- **Cover Drive Cricket Academy** (Premium, active): `student@` · `parent@` (two children) · `coach@` (also Head Coach) · `admin@` · `manager@` · `lakeside.manager@` (Lakeside branch only) · `frontoffice@` (custom “Front office” role), all `@academy.test`.
- **Eden Strikers Academy** (Standard, trial ending in 3 days): `admin@edenstrikers.test`.
- **Lord's Juniors Cricket Club** (Basic, lapsed): `admin@lordsjuniors.test` shows the locked screen.

To sign in with a mobile code, use parent `9800000005`, coach `9800000004`, player `9800000006` or admin `9800000002`. Until an SMS gateway is connected, the code is shown on screen (never in production).

## What's built (BRD references)

- **Auth & RBAC** – six roles, email + password, lockout after 5 failed attempts, 8 h sessions (FR-A01–A09). Access is enforced in the API: parents see only linked children, coaches only their batches (FR-G06, NFR-02).
- **Academy setup** – players (single + CSV bulk), parent linking, consent, batches, coaches, staff accounts, soft delete (Module B).
- **Sessions & manual attendance** – present / late / absent / excused / leave, 24 h lock, absence alerts to parents (FR-L19–L25).
- **Batch-mode evaluation** – configurable checklists with rubrics, 1–5 ratings, attitude, strength/weakness tags, drill assignment, daily vs formal (×2), 48 h edit lock with admin override (Module D).
- **Scoring engine** – BRD §8: normalisation, weighted discipline scores, rolling 30-day window, role-based weights, discipline & consistency score, peer-group rankings with minimum-session eligibility, most improved, needs attention.
- **Dashboards** – player profile with trends, skill breakdown, feedback, drills, attendance calendar, badges; coach day view; academy dashboard with batch and coach effectiveness (Modules E–I).
- **Videos** – upload up to 200 MB, served only via signed, expiring URLs (FR-C03, NFR-03).
- **Notifications, configuration, audit log** (Modules J, K).

### Phase 2

- **Face-recognition attendance** (Module L Phase 2). The browser runs `@vladmandic/human` (face detection, embedding, anti-spoof and liveness), with models served from `cricket_frontend/public/models`. Only the numeric embedding is sent; no photo is uploaded.
  - **Storage.** The server averages 3–5 captures into one template, encrypts it with AES-256-GCM under `FACE_KEY`, and never sends templates to any client.
  - **Matching.** Matching is server-side cosine similarity with three bands: auto-mark, coach confirms, or manual.
  - **Safeguards.** Faces from other batches are flagged as guests rather than marked. Duplicate check-ins are blocked, and late check-ins are detected using a grace window. Changing a face check-in by hand requires a reason. Every scan goes to the scan log, and parents are notified on check-in.
  - **Consent and retention.** Enrolment needs separate biometric consent from a parent. Withdrawing consent deletes the template immediately. A daily retention job deletes templates for inactive students, missing consent, or long disuse.
- **Leave requests** (FR-L23). A parent requests leave and the batch coach or an admin approves it. Approval pre-marks the affected sessions as Leave. Leave and excused sessions don't count against attendance.
- **Attendance alerts** (FR-L26). Coaches and admins are alerted after N absences in a row, and get a weekly digest of players below the threshold.
- **Reports** (§10). The catalogue covers R02, R03, R05–R09 and R11–R15, plus a player export. Coaches see only their own batches. Every report can be viewed on screen or downloaded as Excel (`exceljs`) or PDF (`pdfkit`), and every export is audited.
- **Monthly report cards** (R01, FR-E09). These are PDFs. They are generated by a job on the configured day each month and notified to players and parents. A card can also be downloaded for any date range.
- **Announcements** (FR-J03) go to everyone, to a role, or to one batch. **Coach evaluation reminders** go out each evening (FR-J04).
- **Notification channels** (FR-J02). Push, email, SMS and WhatsApp are switchable in Settings. Each channel has a pluggable provider in `src/notify.js`, and every delivery is logged in `notification_deliveries`.
- **Jobs.** `src/jobs.js` runs every 10 minutes and is idempotent via `job_runs`. Set `DISABLE_JOBS=1` to turn it off.

### Phase 3

- **Video annotation and comparison** (FR-C07, FR-C08, FR-F03).
  - Coaches pin notes to a moment in a clip, marked *Good*, *Work on* or *Note*, and can draw on the frame.
  - Players and parents see the notes on a timeline, with slow motion (0.25×/0.5×) and frame stepping.
  - **Compare** plays two clips side by side. You step each one to the same moment, tap **Sync here**, then play both together.
- **Multi-branch** (FR-B07, FR-K01).
  - Admins manage branches in **Manage → Branches**, and every batch belongs to one branch.
  - The academy dashboard and all reports can be filtered by branch.
  - Face matching only considers players of the session's branch (FR-L12).
- **Kiosk mode** (FR-L10).
  - An admin pairs a tablet in **Manage → Kiosks** and gets a one-time code. Only its hash is stored.
  - Players then check themselves in and out at `/kiosk`. Only confident matches are marked, and anyone borderline is told to see their coach. No name is ever guessed on screen.
  - Kiosks use a stricter liveness bar. Demo pairing code: `ck_cover-drive.demo-central-gate` (codes start with the academy's web address).
- **Group scan and check-out** (FR-L09, FR-L15).
  - Coaches can scan up to 8 faces in one frame. Each player matches at most once; confident matches are marked as `group_face`, and the coach confirms the rest one by one.
  - Check-out works by face, by kiosk, or by hand ("Check out all"). It records practice time, and a check-out within 5 minutes of check-in is refused.
- **Offline mode** (FR-C05, NFR-14, FR-L18).
  - Coaches can mark attendance, save evaluations and scan faces with no signal. The changes wait in IndexedDB and sync automatically when the phone is back online.
  - Screens opened earlier load from a per-user cache, which is cleared on sign-out.
  - Offline face scans keep their capture time, so lateness is judged fairly. The server accepts them for 24 h (configurable).
  - Production builds also register a service worker so the app shell and face models open offline.
- **Regional languages** (NFR-13). The app has English, हिन्दी and বাংলা (Bengali), switchable from the sidebar, the login screen and the kiosk. Strings are keyed by their English text in `src/lib/i18n.jsx`, so adding a language means adding one dictionary.
- **Coach rating calibration** (§8.7).
  - For each coach, the app compares their ratings with other coaches' ratings of the *same players* in the same discipline. If there are too few shared players, it falls back to the academy average.
  - Coaches more than ±5 points out are flagged as generous or strict, with a per-discipline breakdown.
  - This appears as a dashboard card and as report **R16**. Scores are flagged, not adjusted.
- **Evaluation edit requests** (§10.4). After the 48 h lock, a coach can ask to change an evaluation. An admin approves a single-use unlock valid for 24 h. The edit is audited as `post_lock_edit`.

### Completion phase (remaining BRD requirements)

- **Mobile number + SMS code sign-in** (FR-A02).
  - Codes are 6 digits, single use, and expire after 5 minutes (configurable). Only a hash is stored.
  - Each number gets at most 3 codes per 15 minutes, and wrong codes count towards the account lockout.
  - The reply is the same whether or not a number is registered, so numbers can't be probed.
- **Two-step sign-in with an authenticator app** (§12 "MFA for admins").
  - Any staff member can turn it on in **Account & security** by scanning a QR code. They get 8 single-use recovery codes.
  - The academy Admin can require it for all Admins in Settings. Admins without it then see a setup screen and can't use the app until it's done.
  - Admins can reset it for someone who lost their phone (only the full Admin can reset another admin). Every change is audited.
- **Head Coach moderation** (FR-D10, §8.7).
  - An admin marks a coach as Head Coach in **Manage → Staff**. The Head Coach can then read every player's profile.
  - **Review** lists other coaches' ratings, with the ones that stand out first: far from what colleagues gave the same player, an extreme score, or matching a coach's calibration lean.
  - The Head Coach (or an Admin) can approve a rating, adjust it (the original ratings are kept in its history and the audit log), or send it back. Sending back gives the coach a one-time 24 h unlock.
- **Parent ↔ coach messages** (FR-G09: "moderated, logged").
  - A parent writes about one child, and all coaches of that child's batch can reply. Coaches can also start a conversation.
  - Messages are never edited or deleted. Messages containing phone numbers, emails, links or blocked words are held until an Admin delivers or hides them. Admins can also hide any message later, giving a reason.
  - Senders are told when a message is held or hidden, and every moderation action is audited.
- **Branch-scoped managers.** An admin can limit a Manager to one branch in **Manage → Staff**. Their dashboard, players, rankings and reports then cover that branch only, enforced in the API.
- **Backup and restore** (FR-K08, NFR-15).
  - A consistent SQLite snapshot is taken daily (RPO ≤ 24 h). The academy Admin can also back up on demand, download a backup for off-site storage, or upload one.
  - Restoring takes about a second and needs the password. A safety copy is saved first, and the whole restore happens in one transaction.
  - The audit log is never rolled back. Backups are stored in `data/backups` (`BACKUP_DIR`). **Videos in `uploads/` are not included.**

### Roles & permissions, voice comments

- **Custom roles and permissions** (FR-A06).
  - The academy Admin edits a permission matrix in **Settings → Roles & permissions**. It has 20 permissions in four groups (academy, communication, coaching, insights), for example adding players, managing staff, sending announcements, moderating messages, approving leave, and viewing versus downloading reports.
  - A custom role is based on Coach, Admin or Manager. The base decides whose records people see (a coach-based role still sees only its own batches); the ticks decide what they can do. A role can never get a permission its base can't hold, such as a coach managing staff.
  - Built-in roles start with exactly the access they had before, so nothing changes until someone edits them. The built-in Admin always has everything the academy's plan includes.
  - Staff managers assign a custom role in **Manage → Staff**. Only the full Admin can change an admin's role, and nobody can change their own. Deleting a role moves its people back to the plain base role.
  - Every change is enforced in the API (`requirePerm` in `src/permissions.js`) and audited with old and new values. Navigation, Manage tabs and report downloads follow the same permissions.
  - Demo: `frontoffice@academy.test` (Front office, admin-based) can add players, send announcements, moderate messages, approve leave and run reports, but can't manage staff, batches, branches, settings or the audit log.
- **Voice-to-text comments** (FR-D11). A microphone button on session comments, the Head Coach review note and the message box. It uses the browser's speech recognition in Indian English, Hindi or Bengali (following the app language) and appends to what is already typed. It is hidden in browsers without support (e.g. Firefox). The browser vendor may process the audio; the text reaches our server only when saved.

### Google and Apple sign-in

- **What it does.** "Continue with Google" and "Continue with Apple" appear on the login screen once the academy's client IDs are set. They sign in people who **already have an account**; nobody can sign up this way.
  - A Google or Apple account whose verified email matches an academy account is connected on first use.
  - Anyone else (for example Apple's "Hide my email" addresses) signs in once with email or mobile and connects Google/Apple under **Account & security**, where they can also disconnect it.
  - Two-step sign-in still applies: Google or Apple replaces the password, not the authenticator code.
- **How it's checked.** The browser gets a signed ID token from Google or Apple. The server checks it against the provider's published keys (cached, refreshed when keys rotate), plus issuer, audience, expiry, verified email and a one-time nonce from our server, so a token can't be replayed. No client secret or provider access token is stored. Every connect, disconnect and sign-in is audited.
- **Settings.** The academy Admin can switch provider sign-in off in **Settings → Sign-in & security**.
- **Setting it up** (add to `.env`, then restart the backend):
  - **Google:** in Google Cloud Console create an *OAuth client ID* of type *Web application*, add the app's address (e.g. `https://app.youracademy.in`, and `http://localhost:5173` for testing) under *Authorised JavaScript origins*, then set `GOOGLE_CLIENT_ID`.
  - **Apple:** in Apple Developer create a *Services ID* with *Sign in with Apple* enabled, add the app's domain and return URL, then set `APPLE_CLIENT_ID` (the Services ID) and `APPLE_REDIRECT_URI` (the same return URL). Apple needs HTTPS and doesn't accept `localhost`.

### Multi-academy SaaS (Super Admin console)

The app is a multi-tenant platform. Each cricket academy is an **organization** with its own separate database (`data/orgs/<web-address>.db`), so one academy's data can never appear in another. A small platform database (`data/platform.db`) holds the academies, plans, subscriptions and the platform audit log.

- **Roles.**
  - The **Super Admin** is the software owner. They sign in to a separate **platform console** and do not use any academy's screens.
  - Each academy's **Admin** now has everything the old Super Admin had inside an academy: Settings, Roles & permissions, Backups, adding and managing other Admins, and two-step sign-in rules. All of this is limited by the academy's plan.
- **Academies.**
  - The Super Admin creates an academy (name, web address, city, first Admin, plan, trial or paid). The new academy gets its own database with the drill library, a "Main ground" branch and the Admin account. A one-time temporary password is shown to pass on.
  - Each academy's page shows live usage against plan limits (players, staff, branches, video storage), activity in the last 30 days, its Admins (with a password reset for support), billing contact and notes, and the full subscription history.
  - The Super Admin can edit or archive an academy; archiving locks everyone out and keeps the data, and it can be restored.
- **Plans.**
  - Create and edit any number of plans. Basic, Standard and Premium come ready-made.
  - Each plan sets a price, billing period (1, 3, 6 or 12 months), free-trial days, included features, usage limits (empty means unlimited) and whether it is offered.
  - The features a plan can include are face check-in, gate kiosk, video feedback, parent↔coach messages, Head Coach review, Excel/PDF exports, custom roles, Google/Apple sign-in and voice-to-text. Core coaching is in every plan.
  - Feature and limit changes apply to academies at once. A price change applies from each academy's next renewal.
- **Subscriptions.**
  - **Upgrade or downgrade** at any time. The screen shows exactly which features and limits are gained or lost. The end date is kept unless a new period is started; converting a trial always starts one.
  - **Renew** records a payment (amount, reference) for 1 to 12 periods and extends the end date.
  - **Suspend / reactivate** locks or unlocks the academy at once. **Cancel / undo** stops renewal: the academy works until the end date with no grace period.
  - **Status** is trial, active, grace (keeps working for the grace period after the end date, 7 days by default), expired, cancelled or suspended. Expired and suspended academies see a locked screen with the support email; their data is kept.
  - Academy Admins see their plan, renewal date, usage bars and a plan comparison under **Settings → Subscription**, with a banner when a trial or period is about to end. They get notifications 7, 3 and 1 days before the end date and when grace starts.
- **Enforcement on the server.** Features the plan doesn't include are refused (`plan_feature`) and hidden in the app. Adding players, staff or branches, or uploading video, beyond a limit is refused (`plan_limit`). An academy that is over a limit after a downgrade keeps its data but can't add more.
- **Overview.** Shows the number of academies, monthly recurring revenue, payments in the last 30 days, players across the platform, subscriptions by status, academies per plan, renewals due in 14 days, academies needing attention and recent subscription activity. Everything the Super Admin does is in the platform audit log.
- **Sign-in.**
  - There is one login page for everyone.
  - If the same email and password exist in two academies, the person picks the academy.
  - Mobile-code and Google/Apple sign-in work when the number or email matches exactly one academy account.
- **Setting up.**
  - Set `PLATFORM_ADMIN_EMAIL` and `PLATFORM_ADMIN_PASSWORD` (10+ characters) in `.env`. The owner account is created at first start.
  - An existing single-academy `data/academy.db` becomes the first academy on Premium automatically. Its old Super Admin accounts become platform owner accounts with the same email and password.

## Before going live

- **Biometric data.** Get a legal review (DPDP Act and children's data) before enabling face check-in. Set a real `FACE_KEY` and back it up: losing it means every player must re-enrol.
- **Liveness.** The liveness score is computed on the device and trusted by the server. Kiosks get a stricter threshold and only auto-mark, but an unattended tablet should still be in view of staff or CCTV. A dedicated depth or IR camera would be the stronger fix.
- **Offline face scans.** These sit on the phone as numeric embeddings (never photos) until they sync. They are deleted on sync, or after 24 h unsent. Include this in the biometric notice.
- **Hindi and Bengali translations.** Both cover the same strings: navigation, home screens, profile headings, login, offline messages and the kiosk. Server messages and some detail text are still English, and a native speaker of each language should review the wording.
- **Notification providers.** Until providers are connected, email, SMS and WhatsApp are only logged, not sent (OQ06). Set `NOTIFY_LOG=console` to see them.
- **Camera access.** The camera needs HTTPS on every device except localhost.

- **SMS codes.** Connect an SMS provider in `src/notify.js` (`providers.sms`) before using mobile sign-in for real. While the provider is the log-only one, the code is returned to the screen outside production.
- **Voice input.** In Chrome and Edge, speech is sent to the browser vendor's service for recognition. Mention this in the privacy notice, or turn the feature off if that isn't acceptable.
- **Payments.** Subscription payments are recorded by hand by the Super Admin (amount and reference); there is no online payment gateway or invoice PDF yet. Connect one (e.g. Razorpay subscriptions) before self-serve billing.
- **Backups off the server.** Daily backups sit next to the database. Download them, or sync `data/backups` and `uploads/` to separate storage, so that losing the server doesn't lose both.

## Not built yet

Every BRD requirement is built, plus the multi-academy SaaS layer. Not included: online payment collection and invoices (renewals are recorded by hand), self-serve sign-up for new academies, and custom domains per academy. Google and Apple sign-in only need the client IDs above. Further languages can be added as one dictionary each in `src/lib/i18n.jsx`.
