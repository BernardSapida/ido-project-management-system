<#
.SYNOPSIS
  One command for the LAN-only IPMS server (everything in Docker).

.DESCRIPTION
  Two phases, because only the first one needs internet:

    1. Wi-Fi ON   .\scripts\ipms.ps1 prepare   downloads everything once
    2. Wi-Fi OFF  .\scripts\ipms.ps1           run on ANY router; finds this
                                               laptop's cable address by itself

.EXAMPLE
  .\scripts\ipms.ps1 prepare    # once, with internet
  .\scripts\ipms.ps1            # every time after (the default action is `up`)
  .\scripts\ipms.ps1 status
  .\scripts\ipms.ps1 logs
  .\scripts\ipms.ps1 stop       # data is kept
  .\scripts\ipms.ps1 up -ServerIp 192.168.0.100    # force an address

  Actions: up (default) | prepare | stop | status | logs | reseed | reset
  reseed deletes ALL data, then re-creates the accounts with their dedicated
         signatures (public/images/signatures) and the demo requests.
  reset  stops AND DELETES the database and uploaded files.
#>
param(
	[ValidateSet("up", "prepare", "stop", "status", "logs", "reseed", "reset")]
	[string]$Action = "up",
	[string]$ServerIp,
	[string]$EnvFile = ".env.docker"
)

$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)

function Say($text) { Write-Host "[ipms] $text" -ForegroundColor Cyan }
function Warn($text) { Write-Host "[ipms] $text" -ForegroundColor Yellow }
function Fail($text) { Write-Host "[ipms] $text" -ForegroundColor Red; exit 1 }

function New-Secret([int]$length) {
	$chars = [char[]]"abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	$bytes = New-Object byte[] $length
	$rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
	$rng.GetBytes($bytes)
	-join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
}

function Test-Internet {
	try { [void][System.Net.Dns]::GetHostAddresses("registry.npmjs.org"); return $true } catch { return $false }
}

# ---- finding this laptop's address ------------------------------------------

function Get-PrivateIp($adapter) {
	Get-NetIPAddress -InterfaceIndex $adapter.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
		Where-Object { $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)' } |
		Select-Object -First 1 -ExpandProperty IPAddress
}

# The CABLE address first: it is the one the other laptops reach. The router gives
# a different one on every network, which is why this is looked up each run
# instead of being typed into a file.
function Get-CableIp {
	$cable = Get-NetAdapter -Physical -ErrorAction SilentlyContinue |
		Where-Object { $_.Status -eq "Up" -and $_.PhysicalMediaType -eq "802.3" }
	foreach ($adapter in $cable) {
		$ip = Get-PrivateIp $adapter
		if ($ip) { return $ip }
	}
	return $null
}

function Get-AnyIp {
	$up = Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq "Up" }
	foreach ($adapter in $up) {
		$ip = Get-PrivateIp $adapter
		if ($ip) { return $ip }
	}
	return $null
}

# ---- .env.docker ---------------------------------------------------------------

function Get-EnvValue($name) {
	if (-not (Test-Path $EnvFile)) { return $null }
	$line = Get-Content $EnvFile | Where-Object { $_ -match "^$name=" } | Select-Object -First 1
	if ($line) { return ($line -split "=", 2)[1] }
	return $null
}

function Set-EnvValue($name, $value) {
	$lines = @(Get-Content $EnvFile)
	if ($lines | Where-Object { $_ -match "^$name=" }) {
		$lines = $lines | ForEach-Object { if ($_ -match "^$name=") { "$name=$value" } else { $_ } }
	} else {
		$lines += "$name=$value"
	}
	$lines | Set-Content -Path $EnvFile -Encoding ascii
}

function New-EnvFile($ip) {
	Say "Creating $EnvFile with a new random password set"
	@(
		"SERVER_IP=$ip",
		"DB_PASSWORD=$(New-Secret 20)",
		"STORAGE_SECRET=$(New-Secret 20)",
		"AUTH_SECRET=$(New-Secret 48)",
		"SEED_DEMO_DATA=true"
	) | Set-Content -Path $EnvFile -Encoding ascii
}

# Makes SERVER_IP match THIS network. -RequireCable waits for the router to hand the
# cable an address (it can take a few seconds after plugging in), and refuses to
# continue without one: an app built for the wrong address signs nobody in.
function Initialize-Env([switch]$RequireCable) {
	$ip = $ServerIp
	$source = "given on the command line"

	if (-not $ip) {
		$ip = Get-CableIp
		$source = "the network cable"

		if (-not $ip -and $RequireCable) {
			Say "Waiting for the router to give this laptop an address (up to 40 seconds)..."
			for ($i = 0; $i -lt 20 -and -not $ip; $i++) {
				Start-Sleep -Seconds 2
				$ip = Get-CableIp
			}
		}

		if (-not $ip) {
			$ip = Get-AnyIp
			$source = "Wi-Fi or another adapter"
			if ($ip -and $RequireCable) {
				Warn "No cable address found. Using $ip, which the other laptops on the cable cannot reach."
				Warn "Plug the cable into the TP-Link LAN port and run this again."
			}
		}
	}

	if (-not $ip) {
		if ($RequireCable) {
			Fail "No network address found. Plug the cable into a TP-Link LAN port (not WAN), wait a moment and run again. Or pass one: .\scripts\ipms.ps1 -ServerIp 192.168.0.100"
		}
		$ip = "192.168.0.100"   # placeholder; replaced by the real one on the first run
		$source = "a placeholder (no network yet)"
	}

	if (-not (Test-Path $EnvFile)) {
		# A database made with the old passwords is still on disk, and Postgres only
		# reads its password when it first creates the data. A fresh random one
		# would be rejected and the app would never start.
		$existing = docker volume ls --format "{{.Name}}" 2>$null | Where-Object { $_ -like "*ipms-db-data" }
		if ($existing) {
			Fail "$EnvFile is missing, but a database from an earlier run still exists, and its password was in that file. Restore the file, or start clean with:  .\scripts\ipms.ps1 reset  (deletes the data)."
		}
		New-EnvFile $ip
		Say "This laptop's address: $ip (from $source)"
		return
	}

	$saved = Get-EnvValue "SERVER_IP"
	if ($saved -ne $ip) {
		Say "Address changed: $saved -> $ip (from $source). Rebuilding the app for it."
		Set-EnvValue "SERVER_IP" $ip
	} else {
		Say "This laptop's address: $ip (from $source)"
	}
}

# ---- docker -------------------------------------------------------------------

function Test-Docker {
	if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Fail "Docker is not installed." }
	docker info *> $null
	if ($LASTEXITCODE -ne 0) { Fail "Docker is not running. Start Docker Desktop, wait until it says running, then try again." }
}

function Compose {
	docker compose --env-file $EnvFile @args
	if ($LASTEXITCODE -ne 0) {
		if (-not (Test-Internet)) {
			Warn "There is no internet right now. The first build needs it once: turn Wi-Fi ON and run  .\scripts\ipms.ps1 prepare  (then Wi-Fi off, and run this again)."
		}
		Fail "docker compose $($args -join ' ') failed."
	}
}

function Open-Firewall {
	$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
	if (-not $admin) {
		Warn "Not running as Administrator, so the firewall was left alone."
		Warn "Other laptops may be blocked. Re-run once from an Administrator PowerShell, or open ports 4000 and 4001."
		return
	}
	foreach ($rule in @(@("IPMS app", 4000), @("IPMS storage", 4001))) {
		if (-not (Get-NetFirewallRule -DisplayName $rule[0] -ErrorAction SilentlyContinue)) {
			New-NetFirewallRule -DisplayName $rule[0] -Direction Inbound -Protocol TCP -LocalPort $rule[1] -Action Allow -Profile Private | Out-Null
			Say "Opened port $($rule[1]) ($($rule[0])) for Private networks"
		}
	}
	Warn "If the cable network is marked 'Public', set it to Private or the rules won't apply."
}

# ---- actions ------------------------------------------------------------------

switch ($Action) {
	"prepare" {
		Test-Docker
		if (-not (Test-Internet)) { Fail "No internet. Turn Wi-Fi ON for this step, then run it again. It is the only step that needs it." }
		Initialize-Env

		Say "Downloading the database, storage and base images"
		foreach ($image in @("postgres:16", "chrislusf/seaweedfs", "node:24-bookworm-slim")) {
			docker pull $image
			if ($LASTEXITCODE -ne 0) { Fail "Could not download $image." }
		}

		Say "Downloading and building the app's packages (a few minutes)"
		Compose build

		Write-Host ""
		Write-Host "  Ready to work offline." -ForegroundColor Green
		Write-Host "  Now: turn Wi-Fi OFF, plug the cable into the TP-Link, and run  .\scripts\ipms.ps1"
		Write-Host ""
	}

	"up" {
		Test-Docker
		Initialize-Env -RequireCable
		Say "Building and starting"
		Compose up -d --build
		Open-Firewall

		$ip = Get-EnvValue "SERVER_IP"
		$url = "http://${ip}:4000"

		# Ready means the app answers ON THIS MACHINE, which does not depend on the LAN.
		Say "Waiting for the app to start (up to 2 minutes)..."
		$ready = $false
		for ($i = 0; $i -lt 40; $i++) {
			try { if ((Invoke-WebRequest -Uri "http://localhost:4000/sign-in" -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200) { $ready = $true; break } } catch {}
			Write-Host "." -NoNewline
			Start-Sleep -Seconds 3
		}
		Write-Host ""
		if (-not $ready) { Fail "The app did not start. Run: .\scripts\ipms.ps1 logs" }

		Write-Host ""
		Write-Host "  IPMS is running" -ForegroundColor Green
		Write-Host "  Open on any laptop plugged into the router: $url"
		if ((Get-EnvValue "SEED_DEMO_DATA") -eq "true") {
			Write-Host "  Starting accounts (password @Password123): admin@gmail.com, john.doe@gmail.com, smith.doe@gmail.com,"
			Write-Host "  ido-officer@gmail.com, ido-chairperson@gmail.com, director@gmail.com, budget-officer@gmail.com, head@gmail.com"
		}
		Write-Host ""
	}

	"stop" { Test-Docker; Compose down; Say "Stopped. Data is kept." }

	"status" {
		Test-Docker
		Compose ps
		$ip = Get-EnvValue "SERVER_IP"
		try { $code = (Invoke-WebRequest -Uri "http://localhost:4000/sign-in" -UseBasicParsing -TimeoutSec 3).StatusCode } catch { $code = "no answer" }
		Say "this laptop: http://localhost:4000/sign-in -> $code"
		Say "saved address: $ip (run the script again if the router changed)"
	}

	"logs" { Test-Docker; Compose logs -f --tail 100 app }

	"reseed" {
		Test-Docker
		Initialize-Env -RequireCable
		$answer = Read-Host "This DELETES all data (requests, comments, accounts) and re-seeds. Type RESEED to continue"
		if ($answer -ne "RESEED") { Fail "Cancelled." }
		Say "Rebuilding, wiping and re-seeding"
		Compose run --rm --build -e SEED_RESET=true -e SEED_DEMO_DATA=true setup
		Compose up -d
		Say "Done. Sign in with the starting accounts (password @Password123)."
	}

	"reset" {
		Test-Docker
		$answer = Read-Host "This DELETES the database and all uploaded files. Type DELETE to continue"
		if ($answer -ne "DELETE") { Fail "Cancelled." }
		Compose down -v
		Say "Everything removed. Run .\scripts\ipms.ps1 to start fresh."
	}
}
