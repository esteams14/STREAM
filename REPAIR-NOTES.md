# Website + bot service repair notes
Destination: root of the STREAM repository. Copy these files over it, keeping folders.
No new dependencies or SQL migrations. One new Firestore document (systemConfig/botSource) is created on save.

Order: 1) bot service (bot-service/) 2) website 3) bot repository, then redeploy each server.
Required (already used): the same INTERNAL_API_KEY on website and bot service; SITE_BASE_URL on the bot service.
After deploying, open Admin and save the repository URL once so the durable copy exists.
Also check that the bot service DATABASE_URL points to a database that does not expire or get recreated.

## Server ownership (action needed)
1. Deploy bot service and website. 2. Website > Deploy Bot > settings button (bottom right): save your owner WhatsApp number.
3. Redeploy every server. Until then its .pair / .server commands are refused (old account-wide tokens no longer work).
New Firestore collection: botOwners/{uid}; keep client access to it closed. Shared management is not offered.

## Admin daily coins and settings button
@admin (username "admin" on an admin email) gets 25 coins once per UTC day, automatically, in addition to the manual daily claim.
Checked every 10 minutes while the website is running; a day the server was down the whole time is not back-paid.
Ledger type: admin_daily_grant. Settings button sits above the bottom bar and opens directly (no URL change).
