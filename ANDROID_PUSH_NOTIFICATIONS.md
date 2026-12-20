# SafariBet – Android push notifications (Firebase Cloud Messaging)

Branch: `feature/android-fcm-push`. Nothing here is deployed; nothing was pushed to `cloudflare-migration`.

## How it works

```
event (bet settled, deposit, announcement …)
   └─ notificationService.notify()  ── saves the MongoDB notification (bell/history)   [unchanged]
        ├─ WebSocket broadcast                                                         [unchanged]
        └─ pushService.pushNotification()   NEW
             ├─ finds the player's phones (collection PushToken)
             ├─ ≤ 8 sends per 30 s are made at once, the rest go to the PushJob outbox
             ├─ fcmService: Google OAuth (service-account JWT, Web Crypto) → FCM HTTP v1 messages:send
             ├─ dead token (UNREGISTERED …) → that PushToken row is deleted
             └─ temporary failure → retried by the every-minute cron job "push" (backoff 1/2/5/15/60 min, 5 tries)
```

* Pushes carry `notification` + `data` with `priority: HIGH`, channel `safaribet_alerts`, `tag = notification id`.
  App **closed / background / phone locked**: Android draws it by itself. **Foreground**: `public/js/push.js` shows it as a local notification at once.
* Tapping a push opens the matching page (`/my-bets`, `/account`, `/`) – handled natively in `MainActivity` (whitelisted paths only).
* Covered: bet won / lost / void, cashout, bet corrections, deposit, withdrawal (success / failed), bonus, promotion, system, support replies,
  admin messages, admin broadcasts, campaigns (the last four did not go through `notify()`, so they were wired to the push service too).
* **No duplicates**: (1) the server stamps `Notification.pushSentAt` when Firebase accepted it; the app's local fallback (`appNotify`)
  skips those, waits 90 s for brand-new ones, and shows a local copy only if Firebase never took it; (2) local notifications use a
  deterministic id per notification, so the same one replaces itself; (3) the FCM `tag` replaces retried copies.
* Token lifecycle: registered after login (`POST /api/push/register`, refreshed daily), re-sent when FCM rotates the token, removed on logout
  (`POST /api/push/unregister`, token only, plus deleting the token on the phone and clearing the tray), moved to the new player when someone else logs in on the same phone, capped at 10 phones per player, auto-deleted 120 days after last use.
* New collections only: `pushtokens`, `pushjobs`. One new optional field on **new** notifications: `pushSentAt`. No existing MongoDB record is read-modified or deleted.
* Without the secret everything is a no-op and SafariBet behaves exactly as before.

## One-time setup

1. **Firebase**: console.firebase.google.com → create/choose a project → add an **Android app with package `top.safaribet.app`**.
   Download `google-services.json`. Make sure *Firebase Cloud Messaging API (V1)* is enabled (Project settings → Cloud Messaging).
2. **Server secret** (Project settings → Service accounts → *Generate new private key*):
   ```
   npx wrangler secret put FCM_SERVICE_ACCOUNT_JSON        # paste the whole JSON file (base64 of it also works)
   npx wrangler secret put FCM_SERVICE_ACCOUNT_JSON --config wrangler.staging.jsonc   # staging
   ```
   Optional vars (`wrangler.jsonc` → `vars`): `FCM_IMMEDIATE_SENDS` (default 8), `FCM_CRON_SENDS` (default 40; raise on a paid Workers plan).
3. **GitHub secret** for the APK: repository → Settings → Secrets and variables → Actions → `GOOGLE_SERVICES_JSON` = contents of `google-services.json`
   (or `GOOGLE_SERVICES_JSON_BASE64`). The existing signing secrets (`ANDROID_KEYSTORE_*`, `ANDROID_KEY_ALIAS`) are unchanged.
4. Deploy the Worker when approved (`npx wrangler deploy`); the cron job `push` starts by itself once the secret exists.

## Build the APK

GitHub → Actions → **Build Android APK** → *Run workflow* → in **Use workflow from** choose `feature/android-fcm-push`,
enter the version, leave *require_firebase* on → download the artifact `SafariBet-<version>-apk`.
The workflow now builds the branch you select (it was hard-wired to `cloudflare-migration`), writes `google-services.json` from the secret,
validates it is for `top.safaribet.app`, signs with the saved key exactly as before and finally checks the APK (package id, notification permission, Firebase inside).

## Device acceptance test (needs the real APK + secrets – not possible in the build sandbox)

1. Install, log in, allow notifications. `GET /api/push/status` (with the login token) → `devices: 1`.
2. `POST /api/push/test` (logged in) → a notification appears. Repeat with: app open, app in background, app swiped away, screen locked.
3. Place a small bet / use an admin message to the account → push arrives; tap it → opens My Bets / Home.
4. Open the app afterwards: no second copy of the same notification; bell shows it once.
5. Log out → `POST /api/push/test` now answers *No registered device*. Log in as another player → the first player gets nothing on that phone.
6. Switch off the permission in Android settings → no crash; turning it on and reopening the app registers again.

## Tests

`npm run test:push` (new, 111 checks) and `npm run test:cloudflare-worker` (41). See the delivery notes for the full run.
