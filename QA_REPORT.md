# QA Audit — Cover Drive Cricket Academy (multi-academy SaaS)

Audit date: 8 Dec 2026 · Scope: backend API, React frontend, live Render/Vercel deployment (read-only checks)

## 1. Summary

| Metric | Result |
| --- | --- |
| Unit tests (`npm test`) | 41 / 41 pass |
| End-to-end API tests (`npm run test:e2e`, new) | 79 / 79 pass |
| Browser sweep (7 accounts × desktop / tablet / mobile + direct-URL access checks) | 173 checks, 0 defects (1 finding reviewed and confirmed as correct behaviour) |
| Lint (oxlint) | 0 errors; backend 5 pre-existing warnings (unused params), frontend clean |
| Production build (Vite) | Passes |
| Defects found | 14: 2 Critical, 3 High, 5 Medium, 4 Low |
| Fixed and retested | 10 |
| Open | 4 (1 Critical needs a Render setting, 3 Low need a decision) |

**Release readiness: Ready after critical fixes.** The code is ready. The live Render service must get a strong `AUTH_SECRET` before anyone relies on it (QA-01), and then this build must be deployed.

## 2. How it was tested

- **API:** a new end-to-end suite (`e2e/api.e2e.mjs`) calls the real running API (no mocks). It covers sign-in and sessions, the role/permission matrix, IDOR, isolation between academies, platform owner scenarios (plans, limits, features, upgrade/renew/downgrade/suspend/cancel, history, password reset, archive/restore), daily practice (session → attendance → evaluations → dashboard → rankings → reports), the parent journey, input validation, SQL injection and XSS payloads, media upload and signed links. It refuses to run against hosted URLs.
- **UI:** a headless Edge sweep signed in as the platform owner, admin, manager, branch manager, head coach, parent and player. It opened every nav page at 1440, 820 and 390 px, recorded console errors, failed API calls, horizontal overflow and time to ready, and tried each role's forbidden URLs directly.
- **Security:** code review of auth, tenancy, uploads, backups and access helpers, plus targeted exploit tests run locally. Production was checked with non-destructive reads only; no data was changed there.
- **Not tested** (needs hardware, keys or providers): Google/Apple sign-in (no client IDs configured), real SMS/email/WhatsApp delivery, face check-in with a live camera, offline service worker on a phone, load testing beyond single-user timings, real iOS/Android devices.

## 3. Module results

| Module | Tested by | Result |
| --- | --- | --- |
| Sign-in, OTP, MFA, sessions, lockout | E2E, browser | Pass after fixes QA-07; QA-11/12 open (Low) |
| Roles, permissions, custom roles | E2E matrix, browser direct-URL | Pass after fix QA-06 |
| Academy isolation (tenancy) | E2E (cross-academy tokens, kiosk codes) | Pass |
| Platform console: academies, plans, subscriptions | E2E scenarios 1 & 5, browser | Pass |
| Plan limits and feature gates | E2E | Pass after fix QA-03 (restore bypass) |
| Players, batches, staff, branches | E2E, browser | Pass after fixes QA-06, QA-09 |
| Sessions, attendance, evaluations | E2E scenario 2 & 4 | Pass |
| Dashboards and rankings | E2E, browser | Pass after fix QA-05 |
| Reports (screen, Excel, PDF) | E2E | Pass |
| Leave, announcements, messages | E2E, browser | Pass |
| Video library and media | E2E (real mp4 upload) | Pass after fix QA-04 |
| Backup and restore | Unit + E2E | Pass after fix QA-03 |
| Kiosk | E2E | Pass after fix QA-10 |
| Responsive UI | Browser sweep (3 sizes) | Pass, no overflow, no console errors |

## 4. Defect register

| ID | Module | Description | Severity | Root cause | Fix | Status |
| --- | --- | --- | --- | --- | --- | --- |
| QA-01 | Deployment / auth | On the live Render API, a session token signed with the built-in development secret was accepted. Steps: sign a token with `dev-only-insecure-secret` and call `/api/auth/me`. Expected 401, got 200. Anyone can sign in as any user. | Critical | `AUTH_SECRET` is not set on Render, so the code fell back to a public default | Code: production now refuses to start without a 32+ char secret. Ops: set `AUTH_SECRET` on Render | **Open: needs the Render setting** |
| QA-02 | Startup | A production start with an empty database loaded the demo academies with the published password `Cricket@123`, including a platform owner account | Critical | Demo seed ran unconditionally | Demo loads in production only with `SEED_DEMO=1` | Fixed, retested |
| QA-03 | Backup / restore | A crafted backup could name a video file `../data/platform.db` (deleted or served on later actions) and restore more players or staff than the plan allows | High | Restored rows weren't validated | Restore checks file names, recomputes sizes and enforces plan limits before commit | Fixed, unit test added |
| QA-04 | Video upload | Any file (e.g. HTML) could be uploaded as a "video" and was served from the API origin: stored XSS | High | No type check; original extension kept | Video type and extension allowlist, server-generated names, `nosniff` + `CSP sandbox` on `/media` | Fixed, E2E test |
| QA-06 | Branch managers | A Lakeside-only manager could create players in, move players to, edit batches of and change the status of people in other branches | High | Scope check only on reads | `assertBatchInScope` / `assertUserInScope` on every write | Fixed, E2E tests |
| QA-05 | Rankings | An ordinary coach saw rankings for players outside their batches | Medium | Rankings query not filtered by visible players | Filter by `visibleStudentIds` (Head Coach still sees all, FR-D10) | Fixed, E2E test |
| QA-07 | Sessions | Old sessions stayed valid for 8 h after a password change or reset | Medium | Stateless tokens with no revocation | Tokens carry a password stamp; the app swaps in a fresh token after a change | Fixed, E2E test |
| QA-08 | Rate limiting | Behind Render/Vercel every visitor shared the proxy's IP, so 60 failed logins from anyone locked out everyone | Medium | Express `trust proxy` not configured | Configurable `TRUST_PROXY` | Fixed in code; set `TRUST_PROXY=2` on Render |
| QA-09 | Batches | Saving a batch with a non-existent coach returned 500 | Medium | Missing validation (FK error) | 400 "Unknown coach" | Fixed, E2E test |
| QA-14 | Deployment | Login didn't work on the Vercel site | Medium | Frontend calls `/api` relatively; Vercel had no rewrite to Render | `vercel.json` rewrites | Fixed, deployed, verified live |
| QA-10 | Kiosk | Kiosk code pattern used an unescaped `.` | Low | Regex typo | Escaped | Fixed |
| QA-11 | MFA | The failed-attempt counter for two-step codes resets on a new login, and a code can be reused within its 30 s window | Low | Not tracked server-side | Recommended: persist attempts and the last used time step | Open |
| QA-12 | Sign-in | The lockout response (423) differs from a wrong password (401), so it reveals the email exists after repeated tries | Low | By design (clear user message) | **Business decision:** keep the clear message, or show a generic one | Open |
| QA-13 | Dependencies | `npm audit` reports a High issue in a transitive dependency of `exceljs` | Low | Upstream package | Not reachable (the app only writes workbooks); watch for an `exceljs` update | Open |

Reviewed, not a defect: a default Manager opening `/manage` by URL is sent home. The Manager role is read-only by default, and the nav already hides the link. An admin can grant `players.manage` and the other manage permissions.

## 5. Security summary

- **Verified:** academy isolation (tokens, kiosk codes and IDs can't cross academies); role matrix; IDOR on player profiles, evaluations and reports; SQL injection and XSS payloads are stored as text and rendered escaped; signed media links (tampered signature → 403); password hashing (scrypt); session timeout; lockout; subscription and plan gates on the server, not only in the UI.
- **Fixed in this audit:** QA-02 to QA-10.
- **Action needed in production:** QA-01 and QA-08 (environment variables).
- **Recommended:** QA-11, a decision on QA-12, and watching QA-13.

## 6. Performance

Single user, local machine, demo data:

- Pages reached a ready state in **749 ms on average, 1,629 ms at worst** across 173 page loads. None took over 3 s.
- No failed API calls or console errors during the sweep.
- The Vite build warns that the main bundle is large. Code-splitting the platform console and the face/kiosk screens would improve first load on mobile. This is not a defect.
- No load or concurrency test was run. SQLite with one database per academy suits small and medium academies; measure before onboarding many large ones.

## 7. Production actions (Render)

1. Set **`AUTH_SECRET`** to a random 64-character value (`openssl rand -hex 32`). Required: this build will not start without it in production. Every existing session ends, which is intended.
2. Set **`TRUST_PROXY=2`**.
3. Choose one:
   - **`SEED_DEMO=1`** for a demo site; or
   - **`PLATFORM_ADMIN_EMAIL` / `PLATFORM_ADMIN_PASSWORD`** for a real one.
4. Set **`FACE_KEY`** (64 hex characters) before enabling face check-in.
5. Render's free plan has a temporary disk: the databases, uploads and backups are lost on every redeploy or restart. Use a paid plan with a persistent disk mounted at `data/` and `uploads/` before real use.
