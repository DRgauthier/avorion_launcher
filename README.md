# Avorion Dedicated Server Control Panel (`BarnesWorld_V2`)

Dedicated web control panel and safe-shutdown Node.js bridge for the RG Family Hub Avorion Dedicated Server (`Barnes World` • `BarnesWorld_V2`).

All application files live in the self-contained [`Avorion Server Bridge/`](./Avorion%20Server%20Bridge/) directory:

- `Avorion Server Bridge/package.json` — Express + Socket.IO dependencies and scripts
- `Avorion Server Bridge/avorion-bridge.js` — Port `3007` backend bridge enforcing the 4-stage safe shutdown (`/say` -> 2s -> `/save` -> 3s -> `/stop` -> 15s watchdog) and automatic restart cycle
- `Avorion Server Bridge/public/` — Dark-theme control panel UI (`index.html`, `css/style.css`, `js/app.js`) matching RG Family Hub and `mc-bridge`
- `Avorion Server Bridge/start.bat` — Windows batch launcher
- `Avorion Server Bridge/test/verify.js` — Automated integration test suite

See [`Avorion Server Bridge/README.md`](./Avorion%20Server%20Bridge/README.md) for setup instructions, `website_launch.bat` integration, and Cloudflare Tunnel ingress configuration.
