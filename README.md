# Company Transport Management System

Super Administrator setup, email verification, authentication, and administration dashboard for React/Vite, Express, and MongoDB.

## Workspace scope

The supplied `Backend` and `Frontend` directories were empty. This implementation creates the requested foundation; there was no existing employee request, manager approval, operator booking, registration, or Google Maps code to integrate or regression-test. The dashboard counts employees and managers from the real User collection and departments from the Department collection. Transport request, pending approval, and completed booking totals are now backed by the TransportRequest collection. Unconnected statistics are `null` and displayed as “Not connected yet” until their models exist. Department Management supports creating, editing, and deleting departments with unique names and optional descriptions. Department totals are counted from MongoDB. Other sidebar destinations currently display module empty states.

## Local development on Windows

Prerequisites: Node.js 24 LTS, npm, a MongoDB replica set (or Atlas), and an SMTP account with TLS. MongoDB transactions require a replica set or sharded cluster; standalone MongoDB is intentionally rejected on startup.

1. Configure MongoDB as a replica set. For a **new local development database**, start `mongod --dbpath C:\ctms-data --replSet rs0 --bind_ip 127.0.0.1` after creating the data directory. In `mongosh`, run `rs.initiate()` once. Use your existing deployment procedure for a production replica set.
2. In `Backend`, run `npm ci`, then copy `.env.example` to `.env`.
3. Populate the environment variables below. Generate a JWT secret using `node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"` and store it in `.env`.
4. In `Backend`, run `npm run dev`.
5. In a second terminal, in `Frontend`, run `npm ci` and `npm run dev`.
6. Open **http://localhost:5173**. The app checks `/api/setup/status` and opens `/super-admin/setup` when setup is required.

In development, `localhost`, `127.0.0.1`, and `::1` are accepted as equivalent loopback hosts for `APP_ORIGIN`, with the same scheme and port. Vite uses port 5173 and stops if that port is occupied. If you change the frontend port, update both Vite's port and `APP_ORIGIN`, then restart both servers. Production requires an exact origin match.

Do not commit `.env` or place credentials in frontend configuration. `.gitignore` excludes credentials, dependencies, test database downloads, and build output.

## SMTP and environment configuration

Configure `Backend/.env`:

| Variable                 | Value                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`            | Replica-set MongoDB connection string, e.g. `mongodb://127.0.0.1:27017/ctms?replicaSet=rs0`         |
| `JWT_SECRET`             | Random secret of at least 32 characters                                                             |
| `JWT_EXPIRES_IN`         | `8h` by default; a number followed by `s`, `m`, `h`, or `d`                                         |
| `SMTP_HOST`              | Your SMTP provider or internal relay hostname                                                       |
| `SMTP_PORT`              | `587` for STARTTLS, or `465` for implicit TLS                                                       |
| `SMTP_SECURE`            | `false` for port 587; `true` for port 465                                                           |
| `SMTP_USER`, `SMTP_PASS` | SMTP account credentials; both may be omitted for a trusted relay that permits unauthenticated SMTP |
| `SMTP_FROM_NAME`         | `Company Transport Management System`                                                               |
| `SMTP_FROM_EMAIL`        | Sender address authorized by your mail server                                                       |
| `OTP_EXPIRES_MINUTES`    | `5`; accepted range 1–5                                                                             |
| `OTP_RESEND_SECONDS`     | `60`; minimum 60                                                                                    |
| `APP_ORIGIN`             | Exact browser origin, e.g. `http://localhost:5173`; use your HTTPS origin in production             |
| `NODE_ENV`               | `development` locally, `production` for deployment                                                  |
| `PORT`                   | Backend port, default `5000`                                                                        |
| `WEB_PUSH_ENABLED`       | `false` by default; set `true` after adding a VAPID key pair                                         |
| `WEB_PUSH_VAPID_PUBLIC_KEY` | Public VAPID key used by browsers to subscribe                                                      |
| `WEB_PUSH_VAPID_PRIVATE_KEY` | Private VAPID key used by the backend; keep it secret                                              |
| `WEB_PUSH_VAPID_SUBJECT` | Contact for push providers, for example `mailto:admin@example.com`                                  |

The SMTP connection is checked at startup. Port 587 requires STARTTLS; certificate verification remains enabled. Configure an organization CA through Node's normal trust mechanism (`NODE_EXTRA_CA_CERTS`) if your internal relay uses a private CA. A send failure returns a generic error without exposing SMTP details or creating an account.

## Transport SMS notifications

Set `TEXTWARE_SMS_ENABLED=true` in `Backend/.env`, then configure `TEXTWARE_SMS_URL`, `TEXTWARE_SMS_USERNAME`, `TEXTWARE_SMS_PASSWORD`, and `TEXTWARE_SMS_SENDER_ID` from your TextWare account. Keep the credentials in the ignored `.env` file or your hosting provider's secret settings; do not commit them. The backend sends short status messages to active assigned approvers when a request is submitted, to the requester and relevant booking staff when it is approved, and to involved users when its status changes. Sri Lankan mobile numbers entered as `07XXXXXXXX` or `947XXXXXXXX` are normalized for the gateway. Notifications are queued with the workflow update, and gateway errors do not undo a request or approval.

## Device push notifications

From `Backend`, generate a VAPID key pair with `npx web-push generate-vapid-keys --json`. Put the public and private values in `WEB_PUSH_VAPID_PUBLIC_KEY` and `WEB_PUSH_VAPID_PRIVATE_KEY`, set `WEB_PUSH_VAPID_SUBJECT` to an administrator contact, then set `WEB_PUSH_ENABLED=true`. Keep the private key only in the ignored `.env` or your hosting provider's secret settings. Each staff member then opens **Settings** and chooses **Enable on this device** in each browser/device where they want alerts. The app sends generic push messages to the requester, assigned approvers, and relevant booking staff when a request is submitted or its status changes; request details are not included on the lock screen. Production must use HTTPS, and whether alerts arrive while a browser is closed also depends on that browser and device's push support and notification settings.

## First Super Admin setup

1. Enter full name, a unique username (3–40 letters, digits, dots, underscores, or hyphens), email, password, and confirmation. Passwords must contain at least 12 characters and at most 72 UTF-8 bytes to avoid bcrypt truncation.
2. Submit to receive the six-digit email code. No User record exists yet. Only a bcrypt password hash and HMAC-protected OTP are stored in the temporary setup record.
3. Enter the code within five minutes. A resend is available after 60 seconds, invalidates the previous code, and preserves the failed-attempt count. Five incorrect attempts lock that challenge. Expired challenges are removed by MongoDB TTL cleanup; if an expired or locked record still reserves the account details, wait for cleanup (normally within about a minute after expiry), then restart setup.
4. Verification creates the active, verified `SUPER_ADMIN`, closes setup permanently, deletes pending challenges, issues an HTTP-only JWT cookie, and opens `/super-admin/dashboard`.
5. Sign out and return through `/super-admin/login`, using either username or email.

The browser stores only pending challenge metadata in `sessionStorage`, which is cleared after successful verification. Authentication tokens are never returned in JSON or placed in browser storage.

**Initial setup cannot be repeated through the application after success, even if the account is later deleted.** A permanent `SetupState` marker is committed in the same transaction as account creation. A partial unique index independently permits only one `SUPER_ADMIN` User. Concurrent verification attempts cannot create multiple accounts. Preserve the setup-state collection in database backups; deleting database records manually is outside application guarantees. There is no public registration API and no public role assignment.

## API

| Method | Path                               | Body / result                                                                                          |
| ------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| GET    | `/api/setup/status`                | `{ setupRequired }`                                                                                    |
| POST   | `/api/setup/super-admin`           | `{ fullName, username, email, password, confirmPassword }`; returns `{ setupId, expiresAt, resendAt }` |
| POST   | `/api/setup/verify-otp`            | `{ setupId, otp }`; creates account, sets cookie, returns safe user details                            |
| POST   | `/api/setup/resend-otp`            | `{ setupId }`; returns updated expiry and cooldown                                                     |
| POST   | `/api/super-admin/auth/login`      | `{ identifier, password }`; sets cookie, returns safe user details                                     |
| GET    | `/api/super-admin/auth/me`         | Authenticated Super Admin details                                                                      |
| POST   | `/api/super-admin/auth/logout`     | Clears session cookie                                                                                  |
| GET    | `/api/super-admin/dashboard/stats` | Protected real employee/manager counts and unavailable-module `null` values                            |

All Super Admin APIs other than login require a valid signed JWT and a current active, email-verified `SUPER_ADMIN` database record. A token for EMPLOYEE, MANAGER, OPERATOR, or ADMIN is rejected. Login errors do not distinguish nonexistent accounts, wrong passwords, or inactive accounts. AuditLog records setup requests, resends, rejected codes, account creation, login results, and logout, without passwords, codes, or tokens.

Limits: ten initial/resend requests per IP per 15 minutes (shared), 30 verification requests per IP per 15 minutes, ten login requests per IP per 15 minutes, plus a general 300 API requests per IP per 15 minutes. Five wrong OTP attempts are enforced transactionally in MongoDB per challenge. HTTP rate limit stores are process-local: deploy one API process, or add a shared store before horizontal scaling. With the default untrusted-proxy configuration, a reverse proxy's clients share the proxy's limit. Configure narrowly scoped trusted proxies and a shared rate-limit store when deploying behind a load balancer; never trust arbitrary forwarded IP headers.

## Verification

From `Backend`:

```powershell
$env:MONGOMS_DOWNLOAD_DIR = 'C:\dev\pickmeReq\.mongodb-binaries'
npm test
npx playwright install chromium
npm run test:e2e
```

From `Frontend`:

```powershell
npm run build
```

Integration tests use an isolated temporary MongoDB 8.0 replica set. The first run downloads the MongoDB binary; no configured deployment database is touched. Tests cover complete setup/login/logout, concurrent creation, concurrent guesses, expiry without TTL, cooldown, resend failure, five-attempt lockout, role restrictions, inactive accounts, unique indexes, validation, secret-safe responses, origin checks, rate limits, and permanent closure after account deletion.

The browser test runs the real React app and API with an isolated database and an in-process mail capture. It covers desktop/mobile layout, password visibility, OTP verification, automatic login, logout, email login, protected routes, and setup redirection after completion. Screenshots are written to `Backend/artifacts/`. No OTP is exposed by a test-only HTTP endpoint. Mail delivery to a real mailbox requires your SMTP credentials and must be checked in your environment.

## Internal Windows Server deployment

Build `Frontend` and serve its `dist` directory through IIS or your existing HTTPS web server. Configure SPA fallback to `index.html` for frontend routes, and proxy `/api/*` to the Express process without rewriting the `/api` prefix. Serve the UI and API from the same origin. Set `APP_ORIGIN` to that exact HTTPS origin and `NODE_ENV=production`; production cookies use `Secure`, `HttpOnly`, and `SameSite=Strict`. Do not use Vite's development server as the production web server. Run `npm start` in `Backend` under your existing Windows service manager. Keep the API port restricted to the reverse proxy, restrict MongoDB access, and retain the setup marker and audit collection with normal database backups.

The frontend is installable as a Progressive Web App on HTTPS (or localhost during development). On Windows, open the site in Edge or Chrome and choose **Install app**; on Android, use Chrome's **Install app** or **Add to Home screen** option. On iPhone/iPad, open the site in Safari and choose **Share → Add to Home Screen**. IIS must serve `.webmanifest` files as `application/manifest+json`. The service worker caches the app shell and static assets for offline startup; authenticated API requests are never cached and still require a network connection.

## Created and modified files

There were no existing source files. The implementation adds:

- `.gitignore`, `README.md`
- `Backend/package.json`, `Backend/package-lock.json`, `Backend/.env.example`
- `Backend/src/config.js`, `Backend/src/models.js`, `Backend/src/mail.js`, `Backend/src/app.js`, `Backend/src/server.js`
- `Backend/test/setup.test.js`, `Backend/e2e/workflow.test.js`
- `Frontend/package.json`, `Frontend/package-lock.json`, `Frontend/index.html`, `Frontend/vite.config.js`
- `Frontend/src/api.js`, `Frontend/src/main.jsx`, `Frontend/src/styles.css`

Build output, installed dependencies, downloaded test binaries, and browser screenshots are generated artifacts.
#   p i c k m e s y s t e m  
 #   p i c k m e s y s t e m  
 #   p i c k m e s y s t e m  
 
## Department Management

Open Department Management from the dashboard navigation. Enter a name (2?100 characters) and an optional description (up to 500 characters). Names are unique regardless of case or repeated spaces. Edit updates an existing department; Delete requires confirmation. Data persists in MongoDB and changes update the dashboard count.

All department APIs require the verified, active Super Admin session:

| Method | Endpoint | Action |
| --- | --- | --- |
| GET | /api/super-admin/departments | List departments |
| POST | /api/super-admin/departments | Create with name and optional description |
| PUT | /api/super-admin/departments/:id | Update name and description |
| DELETE | /api/super-admin/departments/:id | Delete department |

Users can be assigned to departments through User Management. Departments with assigned users cannot be deleted until those users are reassigned or unassigned.

## User Management

Super Administrators can create, edit, and delete Admin, Employee, Manager, and Operator accounts through User Management. Each managed user has a name, unique username, contact number, role, active/inactive status, and optional department. Email is not required by User Management. Search supports names, contact numbers, roles, and departments. The Super Administrator account is excluded and cannot be changed or deleted through these APIs.

User Management passwords require at least 6 characters and at most 72 UTF-8 bytes. Initial Super Administrator setup requires at least 12 characters. Passwords are hashed using bcrypt and never returned. An empty password field while editing preserves the current password. Created accounts are not marked email verified. Staff sign-in is available at /login for the SOP transport workflow. Transport request details are collected on each request; Super Admin sidebar grants control approval and booking, with role defaults for legacy accounts.

| Method | Endpoint | Action |
| --- | --- | --- |
| GET | /api/super-admin/users | List users with department names |
| POST | /api/super-admin/users | Create user |
| PUT | /api/super-admin/users/:id | Update user and department assignment |
| DELETE | /api/super-admin/users/:id | Delete user |

Create accepts fullName, username, contact, password, role, status, and departmentId (an existing department ID or null). Update accepts the same fields with password optional. All routes require an active, email-verified Super Administrator session. Department assignments and deletion use transactions to prevent dangling references.

## Custom roles

User Management has separate Users and Roles sections. In Roles, enter a unique role name and optional description. Created roles immediately appear in the user creation/editing Role selector and are stored in MongoDB. Existing built-in role values remain unchanged. Custom roles can be assigned to new or existing users and searched by display name.

GET /api/super-admin/roles lists built-in and custom roles. POST /api/super-admin/roles accepts name (2-100 characters) and optional description (up to 500 characters). Both require the verified Super Administrator session. Duplicate names and built-in/reserved names are rejected. Custom role values use CUSTOM_ followed by the role document ID; user writes reject nonexistent roles.

Custom roles identify responsibilities; they do not grant Super Administrator privileges. Super Admin grants Approval Management for assigned decisions and Booking Management for external booking actions. This section supports creating and listing roles.

User Management requires a contact number with 7 to 15 digits; an optional leading + and spaces, parentheses, dots, and hyphens are accepted. Existing user emails are retained. Initial Super Administrator setup and email verification still require an email address. On startup the old unique email index is replaced with a partial unique index, allowing multiple managed users without email while retaining uniqueness for existing email values.

## SOP transport workflow

Based on the four-page PickMe SOP Simplified document supplied by the user (labelled For management approval). See docs/pickme-sop-mapping.md for the source requirements and integration boundaries.

1. Super Admin: create staff in User Management with basic details, contact and optional department assignment. No Transport profile (SOP) section is required. Choose Sidebar access for requester, approval and booking responsibilities.
2. Staff: open /login and use the assigned username/password. Read and acknowledge the SOP. HR must still explain it to recruits and retain the acknowledgement in their personal file; the stored acknowledgement date supplements that process.
3. Staff requester: create their own Ride/Flash request, enter designation, contact, department/location, approver designation and all Annexure C journey/service details, prepare/copy the WhatsApp text and manually share it before confirming submission. The server records the attestation time. The pickup must be at least 30 minutes away.
4. Assigned authorized approver: inspect need, justification and vehicle eligibility, share approval in WhatsApp and confirm approval in the system at least 30 minutes before pickup. Requests may be rejected or returned with a reason.
5. Administrative Assistant: check completeness and approval, book in PickMe manually, then record the real booking reference and optional driver/tracking details. No external booking is made by this application.
6. Requester: coordinate with the driver and report delays/issues; verify pickup, route, destination and completion message before marking complete. Changes and cancellations to a booked trip require the Administrative Assistant to resolve the external booking. Changed trips must be corrected and reapproved before rebooking.

Super Admin can monitor Transport Requests, Approval Management and Booking Management. Workflow actions require the responsible staff account. Dashboards show real transport counts. Each request retains requester/approver snapshots, a dated actor/action history and prior booking references in the history. Concurrent/stale actions are rejected using a version counter.

Staff authentication uses a separate HttpOnly cookie limited to /api/transport, with role/status checked against the current database record. Existing Super Admin authentication is preserved. Staff with Transport Requests access can submit their own requests after acknowledgement. Super Admin grants Approval Management and Booking Management access explicitly. Legacy accounts use Manager/Admin approval and Operator booking defaults. Typed designations and custom role names do not grant elevated permissions. This follows the user's later instruction to remove account-level transport profiles.

Main endpoints: POST /api/transport/auth/login, POST /api/transport/auth/logout, GET /api/transport/me, POST /api/transport/acknowledge, GET /api/transport/approvers, GET/POST /api/transport/requests, PUT /api/transport/requests/:id, POST /api/transport/requests/:id/action, GET /api/transport/requests/:id/message. Super Admin monitoring uses /api/super-admin/transport. All write routes retain the origin checks and API rate limits.

WhatsApp delivery, actual PickMe reservations, driver GPS tracking and external cancellation/amendment are manual operations; no service integration credentials were provided. Reports and general Audit Logs sidebar modules are still separate future modules; transport history is available on each request.

User Management now uses a full-width directory table with one row per user, search, role/department/status filters, and ten-row pagination. Add user opens the creation dialog; row actions open editing or deletion confirmation. Transport profile fields are removed from both create and edit dialogs. On small screens, the table scrolls horizontally within its own region.


## Staff sidebar access

Super Admin chooses Sidebar access checkboxes in User Management when creating or editing a user. Options are Dashboard, Transport Requests, Approval Management, Booking Management, Reports and Request History. Explicit selections control navigation and backend actions independently of role labels. Approval access allows decisions on assigned requests; booking access allows viewing all transport requests and recording external PickMe booking actions. Reports and history use the same record visibility as the user's account. Empty access allows sign-in with an access-not-assigned notice.

Legacy accounts without stored selections retain role defaults: Dashboard/Requests for staff, Approval Management for Manager/Admin, and Booking Management for Operator. Existing selections are preserved when roles change; Use role defaults resets the selection. User/role/department administration remains in the Super Administrator portal. Permission changes apply to the next API request; Refresh or returning focus to the staff portal updates its sidebar. Desktop collapse/expand and the mobile navigation overlay are supported.

## Department booking balances

In Department Management ? Departments, set each department's allocated amount in LKR. The list shows allocation, spent amount, and available balance. To top up, edit the department and increase its total allocation (for example, increase 10,000 to 12,000 to add 2,000). Allocation cannot be reduced below recorded spending.

Saving BOOK or COMPLETE_BOOKING debits the request's original department. Insufficient balance rejects the save with the available amount and minimum top-up required. Amount revisions charge/refund only the difference; confirmed cancellation or confirmed change releases the recorded debit. Request and balance updates commit in one MongoDB transaction, preventing concurrent overspending and duplicate debits.

Department allocations are cumulative, with no automatic weekly reset. This is separate from existing company weekly allocations. Existing historical bookings are not retroactively deducted: set the department allocation to its available opening credit when enabling this feature. Departments with zero allocation must be funded before recording new booking amounts. This validation applies to saving in CTMS; it does not cancel or prevent a booking made externally in PickMe.
