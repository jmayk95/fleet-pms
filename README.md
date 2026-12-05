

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

Build before deploying so Wrangler can publish the generated `dist/` assets:

```sh
npm run build
npm run deploy
```

`wrangler.jsonc` points the Cloudflare assets configuration at `dist/`.
