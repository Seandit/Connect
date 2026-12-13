# Anonymous identity: deploy on Vercel (free)

Files: `index.html` (page), `api/identity.js` (server-managed sessions), `package.json`.
Tables are created automatically on the first request.

## Deploy (about 5 minutes, all in the browser)
1. **Database:** sign up at neon.tech (free), create a project, copy the connection string (starts with `postgresql://`).
2. **GitHub:** create a new repo and upload everything in this folder (keep the `api` folder).
3. **Vercel:** vercel.com > Add New > Project > import that repo. Before deploying, open Environment Variables and add:
   - `DATABASE_URL` = your Neon connection string
   - `SESSION_PEPPER` = any long random string (at least 40 characters; keep it secret and never change it, or all sessions become invalid)
4. Click Deploy, then open your `.vercel.app` URL.

## Test
- First visit shows a generated name and avatar.
- Refresh: same identity (the cookie is `HttpOnly`, so you can see it under DevTools > Application > Cookies).
- Clear cookies: a new identity appears.

## Notes
- Cookie: `HttpOnly`, `Secure`, `SameSite=Lax`, `__Host-` prefix; 180-day sliding expiry. Only a hash of the token is stored.
- No rate limiting is built in. Turn on Vercel Firewall rate limiting for `/api/identity` before launch.
- Clearing browser data, incognito, or another device/browser gives a new identity. No recovery exists unless you add one deliberately.
- A reset gives a clean slate, so do not rely on identity alone for bans.
