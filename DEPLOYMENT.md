# TECHVERSE deployment guide (Netlify + Render)

This project is split into two hosted services:

- **Netlify** serves the React/Vite frontend.
- **Render** runs the Express API in `server.ts`.
- **PostgreSQL** stores products, users, saved builds, and other records.
- **Firebase Authentication** handles Google sign-in; **Gemini** powers AI features.

The app's existing UI and feature code are retained. Unknown `/api/*` paths now return a JSON 404 instead of the SPA HTML, which makes missing routes easier to diagnose. The deployment changes route API calls to the Render URL, add CORS support, use Render's assigned `PORT`, and support cloud credentials.

## 1. Deploy the backend to Render

1. Push this project folder to a GitHub repository. Do not commit `.env` files, Firebase service-account files, or API secrets.
2. In Render, choose **New + → Web Service**, connect the repository, and select the repository root as the Root Directory.
3. Configure:
   - Runtime: **Node**
   - Build command: `npm install --include=dev && npm run build`
   - Start command: `npm start`
   - Health check path: `/api/health`
4. Use Node 22 or newer (the project declares this in `package.json`).
5. Add these environment variables in Render:

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `BRAND_NAME` | `TECHVERSE` |
| `APP_URL` | `https://zanfest.netlify.app` |
| `CORS_ORIGIN` | `https://zanfest.netlify.app` |
| `GEMINI_API_KEY` | Your Gemini API key |
| `DATABASE_URL` | Your PostgreSQL connection string |
| `DATABASE_SSL` | `true` if your PostgreSQL provider requires SSL; otherwise `false` |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Full Firebase Admin service-account JSON, pasted as one line |

Render sets `PORT` automatically. The server now reads `process.env.PORT`; do not set a fixed port manually. The project declares Node.js 22 or newer. If you use a Netlify deploy-preview URL or a custom domain, add that exact origin to `CORS_ORIGIN`, comma-separated, with no trailing slash.

### PostgreSQL setup

Create a PostgreSQL database with your chosen provider and copy its **internal** connection string when the database and Render service are in the same provider/network, or its external connection string otherwise. Set it as `DATABASE_URL` on Render. Keep credentials private.

After the database exists, create the tables from the project schema. Run this command from the project root on your computer, with `DATABASE_URL` and `DATABASE_SSL` set in your local shell or `.env` file:

```bash
npm install
npm run db:push
```

This uses Drizzle Kit to create/update the PostgreSQL schema. The application automatically inserts its bundled demo catalog when the first catalog request arrives and the products table is empty. Those catalogue entries are labelled as demo data in the source.

**Do not run `db:push` against a database containing important production data without first taking a backup.** Review schema changes before applying them.

### Firebase Admin setup

1. Open Firebase Console → Project settings → Service accounts.
2. Generate a private key for the correct Firebase project.
3. Copy the complete JSON file contents into Render's `FIREBASE_SERVICE_ACCOUNT_JSON` secret field. Do not put this file in the repository or in a `VITE_` variable.
4. In Firebase Authentication → Settings → Authorized domains, add `zanfest.netlify.app` and any custom domain you use.
5. In Google Cloud/Firebase, make sure the sign-in provider used by the frontend is enabled.

The frontend Firebase web config in `firebase-applet-config.json` is a client configuration, not a service-account secret. Restrict its API key in Google Cloud to the APIs and web referrers appropriate for your deployment.

## 2. Deploy the frontend to Netlify

1. In Netlify, choose **Add new site → Import an existing project** and connect the same GitHub repository.
2. Set:
   - Base directory: repository root (leave blank if the project is at the root)
   - Build command: `npm run build`
   - Publish directory: `dist`
3. Add this environment variable in Netlify → Site configuration → Environment variables:

   | Variable | Value |
   |---|---|
   | `VITE_API_BASE_URL` | `https://YOUR-RENDER-SERVICE.onrender.com` |

   Replace the example with the actual Render service URL. Do not add a trailing slash.
4. Trigger a fresh Netlify deploy after setting the variable. Vite embeds `VITE_` variables at build time, so changing this value requires a new build/deploy.

The included `netlify.toml` and `_redirects` files route client-side page paths to `index.html`. API calls are sent directly to Render using `VITE_API_BASE_URL`.

## 3. Verify the deployment

1. Open `https://YOUR-RENDER-SERVICE.onrender.com/api/health`. It should return JSON similar to:

   ```json
   { "status": "ok", "brand": "TECHVERSE" }
   ```

2. Open `https://zanfest.netlify.app` and refresh the page.
3. Open browser Developer Tools → Network → Fetch/XHR and test Generate PC, AI Advisor, product browsing, comparison, and the tools.
4. Confirm requests go to the Render hostname, not to a Netlify `/api/...` path.
5. If a browser CORS error appears, add the exact frontend origin to Render's `CORS_ORIGIN`, save, and redeploy/restart the Render service.

## 4. Common errors

- **404 from Netlify `/api/...`:** `VITE_API_BASE_URL` is missing or the frontend was not rebuilt after setting it. Set it to the Render service origin and redeploy Netlify.
- **Render `/api/health` returns 404:** check that the Render service is deploying this repository root and starting with `npm start`.
- **CORS blocked:** `CORS_ORIGIN` must exactly match the browser's site origin (scheme + hostname, no trailing slash).
- **Database connection error:** verify `DATABASE_URL`, network access, SSL setting, and that `npm run db:push` completed successfully.
- **Firebase sign-in/token errors:** verify the service-account JSON, Firebase project match, enabled provider, and authorized domains.
- **AI features report missing API key:** set `GEMINI_API_KEY` on Render. Never put it in a frontend `VITE_` variable.
- **Render free service cold start:** the first request after inactivity may take longer while the service wakes up.

## 5. Local development

Create a `.env` file using `.env.example` as a guide. For local frontend/API development, leave `VITE_API_BASE_URL` empty; the Express server serves the Vite app in development mode at `http://localhost:3000`.

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

## Important security notes

- Never commit `.env`, Firebase Admin private keys, database passwords, or Gemini API keys.
- `FIREBASE_SERVICE_ACCOUNT_JSON`, `DATABASE_URL`, and `GEMINI_API_KEY` belong only in Render's secret environment variables.
- `VITE_*` variables are public in the built browser bundle. Only put the public Render API base URL there.
- The included database catalog is demo data, not live verified retail pricing. Review product data and pricing before presenting it as current market information.
