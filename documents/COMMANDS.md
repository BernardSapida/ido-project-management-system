# IPMS: run it (LAN only, no internet)

```
Client laptop ──┐
Client laptop ──┼── TP-Link (LAN ports, WAN empty, Wi-Fi OFF) ──── Server laptop
```

The server needs **only Docker**. Client laptops need only a browser.

## The flow

**1. With internet (Wi-Fi ON), once:**

```powershell
.\scripts\ipms.ps1 prepare
```

Downloads everything and builds. Takes a few minutes. This is the only step that needs
internet.

**2. Wi-Fi OFF. Plug the cable into the router's LAN port (not WAN), then:**

```powershell
.\scripts\ipms.ps1
```

Or double-click `scripts\ipms.cmd` (right-click > Run as administrator the first time, so
it can open the firewall).

It finds this laptop's address from the cable by itself, so a **different router needs no
setup**. It updates `SERVER_IP`, rebuilds the app for it (under a minute, offline), starts
everything and prints the address. Open that address from any laptop on the router.

Works the same on any router, any time, with no internet.

| Account | Email | Password |
|---|---|---|
| Admin | `admin@gmail.com` | `@Password123` |
| Requestor (no signature yet, uploads on first sign-in) | `john.doe@gmail.com` | `@Password123` |
| Requestor (has a signature, owns the demo requests) | `smith.doe@gmail.com` | `@Password123` |
| IDO Officer | `ido-officer@gmail.com` | `@Password123` |
| IDO Chairperson | `ido-chairperson@gmail.com` | `@Password123` |
| Director | `director@gmail.com` | `@Password123` |
| Budget Officer | `budget-officer@gmail.com` | `@Password123` |

## Other commands

```powershell
.\scripts\ipms.ps1 status     # is it running?
.\scripts\ipms.ps1 logs       # app log
.\scripts\ipms.ps1 stop       # stop (data is kept)
.\scripts\ipms.ps1 reseed     # DELETES all data, re-seeds accounts with their signatures, asks first
.\scripts\ipms.ps1 reset      # DELETES the database and uploads, asks first
.\scripts\ipms.ps1 -ServerIp 192.168.0.100   # force the IP
```

## Optional: keep the address from changing

The script copes with a new address, so this is only for convenience (no rebuild, and the
URL you hand out stays the same). Either:

- **Reserve it in the router** (best): in the TP-Link settings (`192.168.0.1` or
  `tplinkwifi.net`) find **DHCP > Address Reservation**, add this laptop (pick it from the
  list or enter its MAC from `ipconfig /all`), give it e.g. `192.168.0.100`, save, then
  re-plug the cable. Menu names vary by model, and it has to be done once per router.
- **Or set it on the laptop**: Settings > Network > Ethernet > IP assignment > Manual, IPv4
  on, address `192.168.0.10`, prefix 24, gateway `192.168.0.1`. Pick one **outside** the
  router's DHCP range, and note it only fits routers on `192.168.0.x`.

Also on the router: turn Wi-Fi off and leave the WAN port empty.

## Before the demo
- [ ] Wi-Fi off on the router and on every laptop; WAN port empty
- [ ] `.\scripts\ipms.ps1 status` shows `200`
- [ ] A full request, submit to final approval, tested **with the internet off**
- [ ] Server date and time are right (approvals are dated), and sleep is set to Never
- [ ] Demo proof: unplug a client's cable and refresh. The site stops loading

## If something fails

| Symptom | Fix |
|---|---|
| "Docker is not running" | Start Docker Desktop and wait |
| Client can't open the page | Run once as Administrator (firewall), set the cable network to **Private**, check the IP with `ipconfig` |
| IP starts with `169.254` | Bad cable, or the cable is in the WAN port |
| Different router | Nothing: run `.\scripts\ipms.ps1` again. It finds the new address and rebuilds |
| "No network address found" | The cable isn't in a LAN port, or the router hasn't answered yet. Check the cable and run again |
| "There is no internet" during a build | The one-time download never happened. Wi-Fi ON, run `prepare` |
| "`.env.docker` is missing" | Don't delete it: the database was made with its passwords. Restore it, or `reset` (deletes data) |
| Sign-in or upload fails after an IP change | Same as above. The IP is built into the app |
| Anything else | `.\scripts\ipms.ps1 logs` |

`.env.docker` holds the passwords and is ignored by Git. Don't delete it after the first
run, because the database was created with those passwords.
