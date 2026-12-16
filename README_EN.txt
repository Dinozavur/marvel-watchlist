MARVEL WATCHLIST — ACCOUNTS AND CLOUD DATABASE

Project files:
- index.html — Marvel Watchlist with account registration/login and automatic cloud sync
- _worker.js — secure Cloudflare Pages backend
- schema.sql — database tables for users, sessions, and personal data
- wrangler.toml — Cloudflare Pages + D1 configuration

IMPORTANT: Upload the entire project. Uploading only index.html is not enough. A D1 database must be configured first.

SETUP (free plan to start):
1. Create an account at https://dash.cloudflare.com/ and install Node.js.
2. Extract the project and open a terminal in the marvel-watchlist-cloud folder.
3. Run:
   npx wrangler login
   npx wrangler d1 create marvel-watchlist
4. Cloudflare will return a database_id. Open wrangler.toml and replace PASTE_DATABASE_ID_HERE with that ID.
5. Create the database tables:
   npx wrangler d1 execute marvel-watchlist --remote --file=schema.sql
6. Create the Pages project (first time only):
   npx wrangler pages project create marvel-watchlist
7. Deploy the site:
   npx wrangler pages deploy . --project-name marvel-watchlist
8. Open the URL provided by Cloudflare.

For later updates, run:
   npx wrangler pages deploy . --project-name marvel-watchlist

ACCOUNT DETAILS:
- Username: 3–24 characters; letters, numbers, and underscores only.
- Password: 8–128 characters.
- No email address is requested.
- Passwords are hashed with PBKDF2-SHA256; sessions use HttpOnly Secure cookies.
- Each account stores its own watched progress, ratings, notes, favorites, and settings.
- Data loads after login and changes sync automatically.

LIMITATIONS:
- There is no automatic password recovery because registration does not collect an email address.
- Existing data stored only in localStorage is not automatically uploaded to the first account. Export it from Settings and import it after logging in; it will then sync to the cloud.
- Keep your Cloudflare account secure. Never share your password.
