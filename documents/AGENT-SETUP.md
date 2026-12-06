# Agent guide: set up IPMS on the server PC

For an AI agent (or a person) setting up this system on a Windows laptop that will act as
a **LAN-only server**. Goal: a working system on a router with **no internet**, reachable
only by laptops plugged into that router by cable.

```
Client laptop ──┐
Client laptop ──┼── router (LAN ports, WAN port EMPTY, Wi-Fi OFF) ──── THIS laptop (server)
```

The server runs three Docker containers: the **app** (port 4000), **PostgreSQL**, and
**file storage** (SeaweedFS, S3-compatible, port 4001). Client laptops need only a browser.

## 1. What to install on the server

| Install | Needed? | Notes |
|---|---|---|
| **Docker Desktop for Windows** | **Yes** | Start it and wait until it says "running". Needs virtualization on (BIOS) and WSL 2 |
| **Git** | Optional | Only to `git clone` the repo. Downloading the ZIP from GitHub works too |
| **Node.js / pnpm** | **No** | Everything builds inside Docker. Do not install them for this |
| **PowerShell** | Already there | Windows PowerShell 5.1 is enough |

Also needed: a Windows account that can run PowerShell **as Administrator** (firewall rules),
and **internet once** (Wi-Fi), for the one-time download.

Check before starting:

```powershell
docker --version
docker info          # must NOT say "Cannot connect to the Docker daemon"
```

## 2. Get the project

```powershell
git clone https://github.com/BernardSapida/ido-project-management-system.git
cd ido-project-management-system
```

The repo deliberately includes `.env.docker` (demo passwords for a closed LAN system), so
no configuration is needed. Do **not** delete it, see the rules below.

## 3. The two phases

**Phase 1: with internet (Wi-Fi ON), once.** From the project folder, in PowerShell:

```powershell
.\scripts\ipms.ps1 prepare
```

Downloads the base images and builds the app's packages (a few minutes). Expect
"Ready to work offline." at the end.

**Phase 2: no internet (Wi-Fi OFF), at the router.** Plug the cable into a router **LAN**
port (never WAN), then, in an **Administrator** PowerShell:

```powershell
.\scripts\ipms.ps1
```

It finds this laptop's cable address by itself, writes it to `SERVER_IP` in `.env.docker`,
rebuilds the app for it (under a minute, offline), starts everything, opens firewall ports
4000 and 4001, and prints the URL. Open it from a client laptop:
`http://<printed address>:4000`.

Repeat Phase 2 on any new router. Nothing needs configuring by hand.

## 4. Starting accounts

All passwords are `@Password123`.

| Account | Email |
|---|---|
| Admin | `admin@gmail.com` |
| Requestor, no signature yet (uploads on first sign-in) | `john.doe@gmail.com` |
| Requestor, has a signature, owns the 16 demo requests | `smith.doe@gmail.com` |
| IDO Officer | `ido-officer@gmail.com` |
| IDO Chairperson | `ido-chairperson@gmail.com` |
| Director | `director@gmail.com` |
| Budget Officer | `budget-officer@gmail.com` |

Signature images for them are in `public/images/signatures/` and are loaded by the seed.

## 5. Verify it works (do all of these)

1. `.\scripts\ipms.ps1 status` prints `-> 200`.
2. From a **client laptop on the cable**, open the printed URL and sign in as
   `smith.doe@gmail.com`.
3. Open any request, then its PDF. The signatures must appear.
4. Sign in as `john.doe@gmail.com`: he is sent to Profile to upload a signature. Upload one
   (any PNG/JPG). It must save.
5. **Unplug the client's cable and refresh.** The page must stop loading. That is the
   "LAN only" proof.

## 6. Rules (please follow)

- **Do not delete `.env.docker`.** The database is created with the passwords in it, and
  Postgres cannot be re-keyed from the file. The script refuses to continue if the file is
  gone but the database remains.
- **Do not run `docker system prune`, "Clean up" or `docker compose down -v`.** They erase
  the saved download (so the server needs internet again) and/or the data.
- **Ask a human before** `.\scripts\ipms.ps1 reseed` (deletes ALL data, re-seeds) or
  `reset` (deletes the database and uploads). Both ask for a typed confirmation.
- **Never open the database port** (5432) or expose anything beyond 4000 and 4001.
- Keep Wi-Fi **off** during the demo, or devices on that Wi-Fi can reach the login page.
- Set Windows sleep to **Never** while plugged in, so the server does not drop mid-demo.

## 7. Commands

```powershell
.\scripts\ipms.ps1 prepare   # Phase 1, needs internet
.\scripts\ipms.ps1           # Phase 2 (default action: up)
.\scripts\ipms.ps1 status
.\scripts\ipms.ps1 logs      # app log
.\scripts\ipms.ps1 stop      # stop, data kept
.\scripts\ipms.ps1 up -ServerIp 192.168.0.100   # force an address
```

`scripts\ipms.cmd` is the same script as a double-click (it cannot take options).

## 8. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "Docker is not running" | Start Docker Desktop, wait for "running" |
| `ENOTFOUND registry.npmjs.org` during a build | The one-time download never happened. Wi-Fi ON, run `prepare` |
| "No network address found" | Cable not in a LAN port, or the router has not answered. Check, wait, rerun |
| Client cannot open the page | Run Phase 2 as **Administrator** (firewall); set the cable network to **Private** (Settings > Network); check `ipconfig` |
| Address starts with `169.254` | No address from the router. Bad cable, or the cable is in the WAN port |
| Sign-in or upload fails after moving routers | Rerun `.\scripts\ipms.ps1`. The address is built into the app and must match |
| Postgres "Authentication failed" | `.env.docker` was regenerated after the database existed. Restore the original file |
| App does not start | `.\scripts\ipms.ps1 logs` |

## 9. How it fits together (for debugging)

- `scripts/ipms.ps1`: finds the cable address, rewrites `SERVER_IP`, runs Docker Compose.
- `docker-compose.yml`: services `db`, `storage`, `setup` (one-off: migrations, bucket,
  seed), `app`. Only ports 4000 and 4001 are published.
- `Dockerfile`: stage `deps` (needs internet, cached) then stage `app` (offline). The app
  address (`VITE_BASE_URL`) is baked into the client bundle, so a new IP rebuilds only `app`.
- `APP_S3_ENDPOINT` (`http://storage:8333`) is what the server uses for storage;
  `APP_S3_PUBLIC_ENDPOINT` (`http://<SERVER_IP>:4001`) is what browsers use to upload.
- `docker/setup.sh`: runs `prisma migrate deploy`, creates the `ipms-uploads` bucket, and
  seeds only an **empty** database (so restarts never reset users' data).
- Data lives in Docker volumes `ipms-db-data` and `ipms-storage-data`.
- More detail for humans: `documents/COMMANDS.md`.

## 10. Known limits

- Email does nothing (no mail server): new users are verified automatically, and there is
  no password-reset email. An admin changes passwords.
- Windows Firewall rules are created for **Private** networks only.
- Not yet tested on every router model. If Phase 2 cannot find an address, pass one with
  `-ServerIp`.
