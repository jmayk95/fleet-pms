

# Fleetline PMS Tracker

Fleetline is a browser-based fleet and preventive-maintenance dashboard. It uses
the configured Google Apps Script integration for authentication and fleet data.

## Requirements

- Node.js 20.19+ or 22.12+
- npm
- Access to the configured Google Apps Script service for sign-in and live data

## Setup and development

```sh
npm ci
npm run dev
```

Vite prints the local development URL. Sign-in requires an authorized account
and a reachable Apps Script service.

## Tests and production build

```sh
npm test
npm run build
npm run preview
```

The production build is written to `dist/`. Vite minifies JavaScript and CSS,
generates content-hashed asset names, and keeps charting and PDF export libraries
in on-demand chunks.

## Cloudflare deployment

Build the Vite site before deploying it. The `npm run deploy` script does both:

```sh
npm run deploy
```

For Cloudflare Builds configured with the `npx wrangler deploy` deploy command,
set the project's **Build command** to `npm run build` (not `exit 0`). This
creates the `dist/` directory referenced by `wrangler.jsonc` before Wrangler
deploys the assets.
