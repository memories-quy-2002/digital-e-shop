# Authentication and email verification

Back to [[index]].

## Provider

- Firebase is the only authentication provider in every environment.
- The client signs in with Firebase Email/Password and sends an ID token to the API.
- The server verifies the token with Firebase Admin, reloads the live user row, and issues the same server-owned cookie session.
- Email/password credentials are never compared against the MySQL users.password column.
- Signup collects first name and last name in separate fields and sends them as `firstName` and `lastName`; the API stores them directly in `users.first_name` and `users.last_name`. Both remain optional at the API boundary for older clients. Legacy `displayName` requests are still supported by splitting at the first whitespace.

## Firebase verification state

Firebase owns the verification email, link, and action-code handling in production and local Auth Emulator flows. After Firebase creates an account, the client calls sendEmailVerification for the signed-in Firebase user with `/account?verification=complete` as the continue URL. Firebase's action handler completes verification before redirecting to the Account page. The app origin must be listed under Firebase Authentication's authorized domains. Firebase can deliver to any recipient address; a paid custom domain is not required.

On that Account landing, the client reloads the Firebase user and obtains a fresh ID token. It submits the token to the authenticated `POST /api/users/me/email-verification/sync` endpoint. The API verifies that the token is verified and belongs to the signed-in user (including legacy Firebase-linked rows), updates `email_verified_at`, and returns the refreshed public user without changing session cookies. The client reloads `/api/users/me` and displays the confirmed status. If the link opens without a signed-in Firebase user, Account asks the customer to sign in and returns them to the same continuation. The same Account continuation is used for verification emails resent from the account. The server does not generate verification tokens or expose verification resend/confirmation endpoints.

The nullable email_verification_token_hash, email_verification_expires_at, and email_verification_sent_at columns remain only for migration and row-shape compatibility with the previous implementation. They are not used to send or consume Firebase verification links.

## Legacy identity reconciliation

When a verified Firebase identity matches a legacy local MySQL row by email, the server links `auth_provider` and `provider_user_id` in place while preserving the legacy `users.id` and its cart/order relationships. Unverified identities are never auto-linked by email.

When an already Firebase-linked row is paired with a recreated Firebase account (for example, after local emulator data is reset), the server may rebind only the provider UID when the email, database user ID, provider type, and previous provider UID all match. This keeps existing cart and order ownership intact. It does not broaden legacy linking: an unverified identity still cannot bind a local row that has no Firebase identity.

## Demo account seeding

The local Auth Emulator fixtures use deterministic UIDs, and the local MySQL seed uses those same values for `users.id` and `provider_user_id`. The production demo-reset workflow first verifies the existing email/password Firebase accounts using read-only Admin SDK calls, then seeds MySQL with their current UIDs and Firebase `emailVerified` state. An unverified Firebase account can still be seeded and sign in; Firebase verification continues to gate checkout and review actions. The workflow does not create accounts, set passwords, or change Firebase users. The preflight runs before the destructive database reset so missing accounts or Admin credentials stop the workflow before MySQL is changed.

## Access policy

AuthGuard does not reject an unverified session. An unverified customer may browse, use the cart, wishlist, account, support, and order history. In Firebase mode, the account page can resend a link through the currently signed-in Firebase user. VerifiedEmailGuard protects authenticated purchase, PayOS checkout-session creation, and review creation. Admins and legacy rows with no verification column value are grandfathered in.

Client protected routes wait for the server-backed `AuthContext` session check before rendering. Anonymous users are redirected to `/login?redirect=<encoded-internal-route>` so a successful Firebase sign-in can return them to the requested page. If a later session check returns `401`, the cached user state is cleared before the same redirect is performed. Loading and authentication failures use semantic status/alert regions rather than leaving a protected page in an indefinite skeleton state.

Auth forms use Firebase error codes for meaningful, non-enumerating messages. Login credential failures share one safe message for unknown users and wrong passwords; Firebase availability failures are reported as service/network errors. Password-reset requests keep the generic response for unknown addresses, while invalid local input and Firebase availability failures use explicit inline alerts. Firebase action-code success and failure remain visible on the reset page instead of navigating away and losing context.

If Firebase delivery fails, account creation still succeeds and the user can retry from the account page while signed in. The server has no separate email provider; Firebase owns production verification, password reset, and email change.
## Customer email delivery

Customer order confirmations are not sent by the current runtime. Database-backed in-app order notifications are the primary order update channel for authenticated customers, while guests use checkout success and protected lookup. Firebase production owns verification, password-reset, and email-change delivery; marketing delivery and its runtime routes have been removed.
## Password reset

Password reset is a client-side Firebase flow. The API does not issue or consume MySQL password-reset tokens.

The local Auth Emulator does not deliver mail. Its `Logs` tab contains the
reset action link with `newPassword=NEW_PASSWORD_HERE`; replace that placeholder
with a URL-encoded disposable password before opening the link.
The emulator then completes the action in its own handler. The client only
passes the app `/reset-password` continuation URL for production, where the
Firebase `oobCode` page handles the reset.
## Email change

Customers submit a new address through the client Firebase verifyBeforeUpdateEmail flow. Firebase sends the verification link and keeps the current address until the new address is confirmed. After the customer signs in again, the server verifies the Firebase claim, checks for an email collision, synchronizes the local user row by Firebase UID, marks it verified, and issues the session.
## Code map

- Firebase client helpers: client/src/services/firebase.ts
- Client signup and account resend: client/src/features/auth/pages/SignupPage.tsx and client/src/features/users/pages/CustomerAccountPage.tsx
- Authenticated email-verification synchronization: client/src/features/users/api.ts and server/src/users/users.controller.ts
- Firebase identity verification and claim synchronization: server/src/auth/firebase-admin.service.ts and server/src/auth/auth.service.ts
- Verification gate: server/src/guards/verified-email.guard.ts
- Public-user compatibility fields: server/src/users/user-public.ts and server/src/users/users.types.ts
- Legacy migration: server/src/database/prisma/migrations/20260910100000_email_verification/
- Password reset: client/src/services/firebase.ts and client/src/features/auth/pages/ResetPasswordPage.tsx
- Email change: client/src/services/firebase.ts and client/src/features/users/pages/CustomerAccountPage.tsx
- Auth guard and return target: client/src/features/auth/components/withSessionCheck.tsx and client/src/features/auth/authRedirect.ts

## Storage diagnostics

The Blob health probe writes a temporary object. Run it with an administrator session and CSRF token using POST /api/blob/health.
