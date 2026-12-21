# Docker Bridge & PWA

Run House Control on any Linux host or home server (NAS, Raspberry Pi, mini PC) as a single Docker container serving both the **device bridge** and the installable **Progressive Web App (PWA)**.

## Quick start

```bash
docker compose up -d --build
```

Open `http://<server-ip>:8099` in your browser.

All persistent data (your saved floor plan, active plan choice, and encrypted-at-rest integration credentials in `/data/secrets` with mode `0600`) lives in the `/data` volume.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8099` | HTTP & WebSocket listening port. |
| `HOST` | `0.0.0.0` | Network interface to bind to. |
| `DATA_DIR` | `/data` | Directory for `plan.json`, `settings.json`, and `secrets/`. |
| `STATIC_DIR` | `/app/public` | Built web UI directory (set automatically in the container). |
| `HOUSE_PASSWORD` | _(unset)_ | Optional password for the PWA sign-in screen. |
| `HOUSE_TOKEN` | _(unset)_ | Optional bearer token for API/WebSocket clients (`Authorization: Bearer <token>` or `?token=<token>`). |
| `TZ` | `UTC` | Timezone for container logs. |

If neither `HOUSE_PASSWORD` nor `HOUSE_TOKEN` is set, authentication is disabled (recommended only inside a trusted LAN or behind your own reverse proxy with auth).

## Supported integrations

Open the gear menu → **Connections** (or `?mode=editor&section=connections`) to configure:

- **Home Assistant** — long-lived access token; lights, switches, climate/AC, temperature sensors, cameras (snapshots & HLS/MJPEG streams), vacuums, and media players, with live WebSocket `state_changed` updates.
- **Philips Hue** — CLIP v2 over HTTPS on your local Hue Bridge (with self-signed cert support and live SSE updates). Press the round link button to pair.
- **Homebridge** — `homebridge-config-ui-x` REST API and Socket.IO updates; lights, outlets/switches, heater-coolers, thermostats, temperature sensors, and TVs. Supports optional 2FA and automatic JWT renewal.
- **IP Cameras** — direct `stream.url` cameras (HLS, MJPEG, JPEG) and Home Assistant cameras are proxied through `/api/camera/proxy/:id` and `/api/camera/hls/:id` to avoid CORS and mixed-content issues in HTTPS PWAs.

> **Note:** Native Apple Home (HomeKit) camera live viewing, Apple TV direct AirPlay 2 / Companion Link pairing, Smart Life, and Roborock remain exclusive to the macOS/iOS native apps in this branch.

## Installing the PWA

- **iOS / iPadOS (Safari):** Open the bridge URL → Share → **Add to Home Screen**.
- **Android / Desktop (Chrome, Edge):** Open the bridge URL → **Install House Control** in the address bar or browser menu.
- For full PWA installation and `Secure` cookies over the internet, place the container behind a TLS reverse proxy (Caddy, Traefik, Nginx Proxy Manager, or Cloudflare Tunnel) forwarding WebSocket upgrades on `/ws`.

## Running locally without Docker

```bash
cd web && npm ci && npm run build
cd ../bridge && npm ci && npm test
npm start
```
