# Docker Bridge & PWA

Run House Control on any Linux host or home server (NAS, Raspberry Pi, mini PC) as a single Docker container serving both the **device bridge** and the installable **Progressive Web App (PWA)**.

## Quick start

```bash
docker compose up -d --build
```

Open `http://<server-ip>:8099` in your browser.

On first launch, the **setup wizard** guides you to create the initial **Admin** account. All integration credentials, users, sessions, and API token records are stored **encrypted at rest with AES-256-GCM** inside `/data/secrets/*.enc` and `/data/auth/*.enc` (mode `0600`).

### Isolated deploy with Dockhand

Use `compose.dockhand.yaml` for a Git-managed stack behind an HTTPS reverse proxy. It does not publish a host port. In Dockhand, set `HOUSE_CONTROL_TRIAL_SUBNET` and `HOUSE_CONTROL_TRIAL_ADDRESS` to match the isolated network and container address, and optionally set `HOUSE_CONTROL_TZ`. Attach the reverse proxy to the same network and forward port `8099` and WebSocket upgrades. Complete first-admin setup privately before making the proxy public.

Enable **Build images on deploy** and use a GitHub push webhook with a shared signing secret. Configure the branch you want to deploy. Store the secret in Dockhand and GitHub's webhook settings, never in the repo. If converting an existing stack, keep its Compose project name and existing `trial-data` volume to preserve `/data`.


#### Outbound cloud integrations

The web app stays on the isolated `trial` network, with its existing proxy and Home Assistant route. A separate `cloud-egress` service has its own outbound Docker bridge. It listens only on a private Unix socket shared with the app: no extra published ports, proxy hosts, household routes for the app, or access to its `/data` volume.

Only cloud integrations registered in `bridge/src/egress/policy.js` can use this path. **Roborock** (regional HTTPS on TCP 443 and MQTT over TLS on TCP 8883) and **Aqara Open Cloud** (regional HTTPS on TCP 443) are registered. The gateway checks the destination, refuses private and other special-use addresses, and dials the checked IPv4 address. The app validates the cloud server certificate against its original hostname and does not follow redirects. Configured local camera, TV, Home Assistant and Homebridge addresses do not use the gateway. For a new cloud integration, add a provider-specific destination policy and opt that integration's client into the socket rather than giving the main app another network.

Keep the existing Dockhand stack variables and `/data` volume. Set `HOUSE_CONTROL_EGRESS_SUBNET` to an unused private subnet (for example an available `/29`); it must not overlap the LAN, VPN, or existing Docker networks. This uses an explicit allocation even on a Docker host whose default address pools are full. Update the Git-managed stack with Build images on deploy so it builds both images. To roll back, revert the Git change and sync the same project; do not remove the stack, network, or data volume. `cloud-egress` has a local socket healthcheck. A healthy gateway does not prove vendor login or device support.

## Encryption at rest (AES-256-GCM)

The bridge encrypts every sensitive store using AES-256-GCM with random 12-byte IVs and per-store Additional Authenticated Data (AAD, e.g. `secret:homeassistant`, `auth:users`).

Master key resolution order:
1. **`HOUSE_MASTER_KEY_FILE`** (or `/run/secrets/house_master_key` when mounted as a Docker secret).
2. **`HOUSE_MASTER_KEY`** environment variable (64 hex chars for a raw 256-bit key, `base64:<32-bytes>`, or a passphrase derived via `scrypt`).
3. **Automatic fallback**: `<DATA_DIR>/.master.key` (randomly generated 256-bit key, mode `0600`).

> For stronger separation of key and ciphertext, prefer mounting an external Docker secret or passing `HOUSE_MASTER_KEY` rather than relying on `/data/.master.key`.

**Legacy migration:** If an older plaintext `/data/secrets/<service>.json` file is found on startup, it is automatically encrypted into `/data/secrets/<service>.enc` and the plaintext file is deleted.

## Users, roles & authorization (RBAC)

Passwords are hashed with `scrypt` (unique 16-byte salt per user) and verified with `timingSafeEqual`. Failed logins are rate-limited (`10` failures per 15 minutes per IP + username).

| Permission | `admin` | `member` | `guest` |
| --- | :---: | :---: | :---: |
| View floor plan & device state | Yes | Yes | Yes |
| Control lights, ACs, TVs, vacuums | Yes | Yes | No |
| View cameras (snapshots / proxy / HLS) | Yes | Yes | Optional (`allowCameras`) |
| Edit floor plan & switch server active plan | Yes | No | No |
| Manage Home Assistant / Hue / Homebridge / Aqara / go2rtc / Roborock / TVs | Yes | No | No |
| Manage users & view vault encryption status | Yes | No | No |
| Manage own sessions & personal API tokens | Yes | Yes | Yes |

- **Last-admin protection:** The bridge prevents deleting, disabling, or demoting the last active `admin`.
- **Stateful sessions:** Stored hashed in `auth/sessions.enc` (30-day TTL, `HttpOnly; SameSite=Lax`, plus `Secure` over HTTPS). Revoking a session or disabling/deleting a user immediately closes their active WebSocket connections (`4001`).
- **Personal API tokens:** Created inside **Account → API tokens** with a role capped at the owner's role and optional expiration. Tokens are prefixed with `hc_`, shown only once, and stored hashed (SHA-256). Use via `Authorization: Bearer <token>` or `?token=<token>`.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8099` | HTTP & WebSocket listening port. |
| `HOST` | `0.0.0.0` | Network interface to bind to. |
| `DATA_DIR` | `/data` | Directory for `plan.json`, `settings.json`, `secrets/`, and `auth/`. |
| `STATIC_DIR` | `/app/public` | Built web UI directory (set automatically in the container). |
| `GO2RTC_URL` | _(unset; `http://go2rtc:1984` in Compose)_ | Default `go2rtc` server URL suggested during discovery. |
| `FFMPEG_PATH` | `ffmpeg` | Path to the `ffmpeg` binary used for native `rtsp://` streaming and snapshots. |
| `HOUSE_MASTER_KEY` | _(unset)_ | 32-byte hex key, `base64:...`, or passphrase for AES-256-GCM encryption at rest. |
| `HOUSE_MASTER_KEY_FILE` | `/run/secrets/house_master_key` (if present) | Path to a file containing the master key. |
| `HOUSE_ADMIN_USER` | _(unset)_ | Optional headless bootstrap username for the first admin (only when no users exist). |
| `HOUSE_ADMIN_PASSWORD` | _(unset)_ | Optional headless bootstrap password for the first admin (only when no users exist). |
| `HOUSE_PASSWORD` | _(deprecated)_ | Legacy single-password bootstrap: creates user `admin` if no users exist yet. |
| `HOUSE_TOKEN` | _(deprecated)_ | Legacy API token bootstrap: creates a seeded admin API token if no tokens exist yet. |
| `TZ` | `UTC` | Timezone for container logs. |

## Import, export & encrypted backups

- **Floor plan & linked devices (`.json`):**
  - Desktop editor: **Import…** / **Export…** in the top bar.
  - Mobile / tablet PWA editor: **Home → Plan file → Import… / Export…**.
  - Admin **Users & security → Backup → Plan file & devices**, or via REST API:
    - `GET /api/plan` (`?download=1` for attachment download, any authenticated user)
    - `PUT /api/plan` (admin only, validates `rooms` and updates live clients)
- **Full encrypted backup (`.hcbackup.json`):**
  - Admin **Users & security → Backup** can export/restore the floor plan, integration credentials (Home Assistant, Hue, Homebridge, Aqara, go2rtc, Roborock, TVs), and users/API tokens in a portable file encrypted with **AES-256-GCM** using a key derived from your backup passphrase via `scrypt`.
  - When restoring onto another Docker host with a different master key, credentials are decrypted with the backup passphrase and automatically re-encrypted under the destination host's master key.
  - Restoring users clears all active sessions and disconnects live WebSockets (`4001`).
  - API endpoints (admin only): `POST /api/admin/backup/export` and `POST /api/admin/backup/restore`.

## Supported integrations

Open the gear menu → **Connections** (admin only) to configure:

- **Home Assistant** — long-lived access token; lights, switches, climate/AC, temperature sensors, cameras (snapshots & HLS/MJPEG streams), vacuums, and media players, with live WebSocket `state_changed` updates.
- **Philips Hue** — CLIP v2 over HTTPS on your local Hue Bridge (with self-signed cert support and live SSE updates). Press the round link button to pair.
- **Homebridge** — `homebridge-config-ui-x` REST API and Socket.IO updates; lights, outlets/switches, heater-coolers, thermostats, temperature sensors, and TVs. Supports optional 2FA and automatic JWT renewal.
- **Aqara (Open Cloud API v3.0)** — lights, switches/plugs, thermostats/AC, temperature sensors, and camera settings (privacy/sleep, status LED, flip, night vision, motion detection, PTZ). Supports **email/phone verification code**, **OAuth 2.0 authorization code**, and **direct access token** auth with automatic token refresh and encrypted `secrets/aqara.enc`. Requires a free project at `developer.aqara.com` (`AppId`, `KeyId`, `AppKey`).
- **go2rtc** — sidecar container (`alexxit/go2rtc`) included in `docker-compose.yml` for RTSP, ONVIF, and Apple HomeKit cameras (Aqara G2H, G2H Pro, G3, E1, G4, G5 Pro…). Features automatic discovery, optional Basic Auth (stored encrypted in `secrets/go2rtc.enc`), proxied fMP4/HLS/JPEG playback with SSRF origin checks, adding streams from the UI, and toggling **HomeKit Server** re-export back to Apple Home.
- **Roborock** — Roborock app account login via emailed code (regional API v4/v1, Hawk IoT API, and encrypted MQTT 5 TLS V1 RPC); lists S, Q, and Qrevo robot vacuums with room cleaning, suction power, mop water level, locate, pause, stop, dock, and live pushed status updates.
- **TVs** — direct LAN control with Wake-on-LAN and automatic Cast media enrichment for:
  - **Apple TV** (AirPlay 2 + MRP tunnel on port `7000` with HAP SRP-6a PIN pairing, tvOS 27.2+ app-detection fixes, and optional Companion Link pairing for installed apps, launching apps, RTI text input, sleep/wake, and channel/guide keys)
  - **Android TV / Google TV** (Remote v2 protobuf over mutual-TLS with auto-generated RSA-2048 client certificate and 6-character hex PIN pairing)
  - **Samsung Tizen** (remote WebSocket on `8002`/`8001` with token pairing + UPnP RenderingControl volume)
  - **LG webOS** (SSAP WebSocket on `3001`/`3000` + pointer input socket)
  - **Roku** (ECP HTTP on `8060`, no pairing)
  - **Google Cast** (Cast v2 protobuf over TLS on `8009`, also used automatically alongside Android TV for now-playing metadata and media controls)
- **IP & RTSP Cameras** — direct `stream.url` cameras (`http://`, `https://`, `rtsp://`, `rtsps://`), Home Assistant cameras, and `go2rtc` cameras are proxied through `/api/camera/proxy/:id`, `/api/camera/snapshot/:id`, and `/api/camera/hls/:id` to avoid CORS and mixed-content issues in HTTPS PWAs. Native `rtsp://` / `rtsps://` streams use `ffmpeg` (preinstalled in the Docker image) to serve live MJPEG on demand and cached JPEG tile thumbnails with zero extra npm dependencies.

## Aqara Cameras, Apple Home & HomeKit Secure Video (HKSV)

Because Aqara's Open Cloud API does **not** expose live video streams, House Control combines **Aqara Cloud** (for camera privacy/LED/PTZ/sensor controls) with local video streams (`rtsp://` or `go2rtc`). You can attach a local `rtsp://` stream address **alongside** an Aqara Cloud camera link in the camera inspector.

Choose the topology that matches your camera model:

### 1. Native RTSP Aqara cameras (G5 Pro, G410, G100, G350, G400) — Native HKSV preserved
These models support local **RTSP LAN Preview** directly inside *Aqara Home → Camera Settings → More Settings → RTSP*.
- **Keep the camera paired directly to Apple Home** — native **HomeKit Secure Video (iCloud+ recordings)** continues working untouched.
- Add the camera's local `rtsp://user:pass@ip:8554/...` URL directly in House Control's camera inspector (served via built-in `ffmpeg`) or add it as a stream in `go2rtc` for lower latency.

### 2. HomeKit-only Aqara cameras (G2H, G2H Pro, G3, E1, G4) — `go2rtc` Client + HomeKit Server re-export
These models have no native RTSP and stream locally only via Apple HomeKit, which allows **one controller at a time**. To share them between House Control and the Apple Home app:
1. **Enable host networking & persistence:** In `docker-compose.yml`, keep the `go2rtc-data:/config` volume mounted so pairings survive restarts, and on Linux uncomment `network_mode: host` on the `go2rtc` service so mDNS discovery works in both directions.
2. **Unpair from Apple Home:** Remove the camera from the Apple Home app (resetting if needed so it advertises as unpaired).
3. **Pair with `go2rtc` as a client:** Open `http://<host>:1984/add.html` → **Apple HomeKit** and pair the camera. It now appears as a stream inside `go2rtc` and can be linked directly in House Control.
4. **Activate `go2rtc`'s HomeKit Server module:** Open House Control → **Connections → go2rtc → Apple Home / HomeKit Server**, select the stream, optionally set an accessory name and an 8-digit PIN (default `195-50-224`), and click **Export to Apple Home**. (This writes the `homekit:` block in `go2rtc.yaml` and restarts `go2rtc`; see [go2rtc/go2rtc.yaml](../go2rtc/go2rtc.yaml) for manual YAML syntax.)
5. **Re-add in Apple Home:** Open the Apple Home app → **+** → **Add Accessory** → **More options**, choose the camera, and enter the 8-digit PIN. Both Apple Home (live view, snapshots, Apple TV PiP) and House Control now receive the camera simultaneously.

### 3. Full HomeKit Secure Video (iCloud+ recordings) on HomeKit-only models (G2H, G3, E1, G4)
`go2rtc`'s built-in **HomeKit Server** re-exports live video and snapshots to Apple Home, **but does not currently implement iCloud+ HomeKit Secure Video (HKSV) recording natively**.
- If you need **both** House Control live view **and** full iCloud+ HKSV recordings on a HomeKit-only model (G2H, G3, E1, G4), run **Scrypted** alongside `go2rtc` and bridge either the camera directly or `go2rtc`'s RTSP restream (`rtsp://<host>:8554/<stream>`) into Apple Home through Scrypted's HomeKit plugin.

> **Docker networking note for TVs & HomeKit:** **Pair by address** works on any routed Docker network (bridge, Dockhand, etc.) as long as the container can reach the TV's IP. Automatic **mDNS/SSDP discovery** — rediscovering Apple TV's ephemeral **Companion Link** port after a reboot, and `go2rtc` HomeKit client/server pairing — requires LAN multicast access (`network_mode: host`, macvlan, or an mDNS reflector such as Avahi).
>
> **Note:** Native iOS/macOS Apple Home camera live viewing and Smart Life remain exclusive to the native apps in this branch; in Docker/PWA, HomeKit cameras are supported through `go2rtc` or Home Assistant.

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
