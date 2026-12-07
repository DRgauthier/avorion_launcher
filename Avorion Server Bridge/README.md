# Avorion Server Bridge — Web Control Panel (`BarnesWorld_V2`)

Self-hosted web control panel and Node.js backend bridge for the **RG Family Hub** Avorion Dedicated Server (`Barnes World` / `BarnesWorld_V2`), running on port `3007`.

Designed to match the **RG Family Hub** and `mc-bridge` dark theme (`#12141a` background, `#1c202a` card surface, `#2e3546` borders, `#38bdf8` sky accent, `#34d399` online green, `#f87171` offline red, `#f59e0b` transition amber).

---

## Safe Shutdown & Restart Protocol

To protect sector XML files and galaxy state inside `C:\avorionserver\userdata\galaxies\BarnesWorld_V2`, all stop and restart actions enforce a strict 4-stage sequence:

1. **Stage 1 — Announce:** Writes `/say Server is saving and shutting down...\n` to `AvorionServer.exe` stdin.
2. **Stage 2 — Force Save:** Waits **2 seconds**, then writes `/save\n` to flush galaxy sectors and player state to disk.
3. **Stage 3 — Native Exit:** Waits **3 seconds**, then writes `/stop\n` to initiate clean native shutdown.
4. **Stage 4 — Watchdog:** Arms a **15-second** watchdog timer. If the process has not exited cleanly, sends `SIGTERM` followed by a forced kill (`SIGKILL` / `taskkill /T /F` on Windows) if still unresponsive.
5. **Auto-Relaunch (Restart only):** Waits for the confirmed `close` event, pauses **3 seconds** so OS file handles fully release, and automatically spawns `AvorionServer.exe` again.

---

## Host Configuration (Defaults)

| Setting | Default Value |
| --- | --- |
| Bridge Port | `3007` |
| Server Directory (`cwd`) | `C:\avorionserver` |
| Executable | `C:\avorionserver\bin\AvorionServer.exe` |
| Launch Arguments | `--server-name "Barnes World" --galaxy-name BarnesWorld_V2 --admin 76561198013152755` |
| Public Address | `avorion.rgfamily.app` |

---

## Quick Start

```bash
cd "Avorion Server Bridge"
npm install
npm start
```

Or double-click `start.bat` on Windows. The control panel will be available at `http://localhost:3007`.

### Run Automated Verification Tests

Uses a simulated `AvorionServer` process to verify `/say` -> `/save` -> `/stop`, clean restart relaunch, watchdog `SIGTERM`/`SIGKILL` escalation, and Socket.IO console streaming:

```bash
npm test
```

---

## API Reference

- `GET /api/status` — Returns `{ online: boolean, statusText: "ONLINE" | "STOPPING" | "RESTARTING" | "OFFLINE", pid: number | null, stage, stageMessage, startedAt }`
- `POST /api/start` — Spawns `AvorionServer.exe` with `windowsHide: true`
- `POST /api/stop` — Executes the 4-stage graceful shutdown sequence
- `POST /api/restart` — Executes the 4-stage graceful shutdown, waits for confirmed exit + 3s cooldown, and automatically relaunches
- `POST /api/command` — Body `{ "command": "/players" }` — writes raw command to server `stdin`
- **Socket.IO Events:**
  - `status` — Live lifecycle and stage progress payload
  - `history` — Rolling buffer (up to 1,000 lines) sent on connect
  - `log` — Real-time `{ id, text, stream, timestamp }` stream (`stdout`, `stderr`, `system`, `cmd`)

---

## Deployment Integration

### 1. Line to Add to `website_launch.bat`

Update the path if you place `Avorion Server Bridge` in a different parent folder:

```bat
start "Avorion Server Bridge" /D "C:\path\to\Avorion Server Bridge" cmd /k "node avorion-bridge.js"
```

Or to launch using `start.bat` (auto-installs `node_modules` if missing):

```bat
start "Avorion Server Bridge" /D "C:\path\to\Avorion Server Bridge" cmd /c "start.bat"
```

### 2. Cloudflare Tunnel Ingress Block (`config.yml`)

Add this entry **above** the final catch-all `service: http_status:404` rule in your `cloudflared` `config.yml`:

```yaml
ingress:
  # ... existing RG Family Hub & mc.rgfamily.app rules ...
  - hostname: avorion.rgfamily.app
    service: http://localhost:3007
  - service: http_status:404
```

Then add a CNAME DNS record in Cloudflare for `avorion` pointing to `<TUNNEL_ID>.cfargotunnel.com` (Proxied) and restart `cloudflared`.
