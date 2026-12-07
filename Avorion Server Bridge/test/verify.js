'use strict';

/**
 * End-to-end automated verification for Avorion Server Bridge.
 * Tests:
 *  1. Launch arguments & working directory
 *  2. GET /api/status schema across all lifecycle transitions
 *  3. POST /api/command stdin forwarding + Socket.IO real-time console streaming
 *  4. POST /api/stop strict 4-stage sequence (/say -> /save -> /stop -> clean exit)
 *  5. POST /api/restart full cycle (safe shutdown -> confirmed exit -> cooldown -> auto-relaunch)
 *  6. Watchdog fallback (SIGTERM when /stop hangs, SIGKILL when SIGTERM is ignored)
 *  7. Concurrency / state-guard rejections (409)
 */

const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const { io: ioClient } = require('socket.io-client');

const BRIDGE_DIR = path.resolve(__dirname, '..');
const BRIDGE_SCRIPT = path.join(BRIDGE_DIR, 'avorion-bridge.js');
const MOCK_SERVER = path.join(__dirname, 'mock-avorion-server.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function waitFor(predicate, timeoutMs = 10000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await sleep(40);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function launchBridge({ port, mockMode = 'normal', timings = {} }) {
  const env = {
    ...process.env,
    PORT: String(port),
    AVORION_DIR: BRIDGE_DIR,
    AVORION_EXE: process.execPath,
    AVORION_ARGS: JSON.stringify([
      MOCK_SERVER,
      '--server-name',
      'Barnes World',
      '--galaxy-name',
      'BarnesWorld_V2',
      '--admin',
      '76561198013152755',
    ]),
    MOCK_MODE: mockMode,
    DELAY_SAY_TO_SAVE_MS: String(timings.sayToSave || 200),
    DELAY_SAVE_TO_STOP_MS: String(timings.saveToStop || 300),
    WATCHDOG_TIMEOUT_MS: String(timings.watchdog || 600),
    SIGKILL_TIMEOUT_MS: String(timings.sigkill || 400),
    RESTART_COOLDOWN_MS: String(timings.restartCooldown || 300),
  };

  const proc = spawn(process.execPath, [BRIDGE_SCRIPT], {
    cwd: BRIDGE_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    try {
      const { status } = await fetchJson(`${baseUrl}/api/status`);
      return status === 200;
    } catch {
      return false;
    }
  }, 5000, 'bridge HTTP server ready');

  return { proc, baseUrl };
}

async function stopBridge(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await waitFor(() => proc.exitCode !== null, 5000, 'bridge process exit');
}

async function runNormalAndRestartTests() {
  console.log('\n[Test Suite 1] Start, Command, Graceful Stop, and Safe Restart...');
  const port = 33071;
  const { proc, baseUrl } = await launchBridge({ port, mockMode: 'normal' });

  const logs = [];
  const statusEvents = [];
  const socket = ioClient(baseUrl, { transports: ['websocket'] });

  socket.on('log', (entry) => logs.push(entry));
  socket.on('status', (s) => statusEvents.push(s));

  try {
    await waitFor(() => socket.connected, 3000, 'Socket.IO connect');

    // 1. Initial status is OFFLINE
    let res = await fetchJson(`${baseUrl}/api/status`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.online, false);
    assert.strictEqual(res.body.statusText, 'OFFLINE');
    assert.strictEqual(res.body.pid, null);

    // Guard check: stop/restart/command while OFFLINE must return 409
    assert.strictEqual((await fetchJson(`${baseUrl}/api/stop`, { method: 'POST' })).status, 409);
    assert.strictEqual((await fetchJson(`${baseUrl}/api/restart`, { method: 'POST' })).status, 409);
    assert.strictEqual(
      (await fetchJson(`${baseUrl}/api/command`, {
        method: 'POST',
        body: JSON.stringify({ command: '/players' }),
      })).status,
      409
    );

    // 2. Start server
    res = await fetchJson(`${baseUrl}/api/start`, { method: 'POST' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.online, true);
    assert.strictEqual(res.body.statusText, 'ONLINE');
    assert.strictEqual(typeof res.body.pid, 'number');
    const firstPid = res.body.pid;

    await waitFor(
      () => logs.some((l) => l.text.includes('Galaxy "BarnesWorld_V2" loaded successfully.')),
      3000,
      'mock startup log'
    );

    // Verify exact args passed
    const argsLog = logs.find((l) => l.text.includes('Received args:'));
    assert.ok(argsLog, 'Expected launch args log');
    assert.ok(argsLog.text.includes('"--server-name","Barnes World"'), 'Expected --server-name "Barnes World"');
    assert.ok(argsLog.text.includes('"--galaxy-name","BarnesWorld_V2"'), 'Expected --galaxy-name BarnesWorld_V2');
    assert.ok(argsLog.text.includes('"--admin","76561198013152755"'), 'Expected --admin 76561198013152755');

    // Duplicate start rejected with 409
    assert.strictEqual((await fetchJson(`${baseUrl}/api/start`, { method: 'POST' })).status, 409);

    // 3. Send admin command + stderr streaming
    res = await fetchJson(`${baseUrl}/api/command`, {
      method: 'POST',
      body: JSON.stringify({ command: '/players' }),
    });
    assert.strictEqual(res.status, 200);
    await waitFor(
      () => logs.some((l) => l.text.includes('Online players (1): Barnes')),
      2000,
      '/players command response'
    );

    await fetchJson(`${baseUrl}/api/command`, {
      method: 'POST',
      body: JSON.stringify({ command: '/stderr-test' }),
    });
    await waitFor(
      () => logs.some((l) => l.stream === 'stderr' && l.text.includes('Simulated stderr warning')),
      2000,
      'stderr streaming'
    );

    // 4. Graceful Stop (verify strict order: /say -> /save -> /stop -> clean exit)
    const stopLogStartIdx = logs.length;
    res = await fetchJson(`${baseUrl}/api/stop`, { method: 'POST' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.statusText, 'STOPPING');

    await waitFor(async () => {
      const s = await fetchJson(`${baseUrl}/api/status`);
      return s.body.statusText === 'OFFLINE' && s.body.online === false && s.body.pid === null;
    }, 5000, 'server clean OFFLINE after /api/stop');

    const stopLogs = logs.slice(stopLogStartIdx).map((l) => l.text);
    const idxSay = stopLogs.findIndex((t) =>
      t.includes('STDIN_RECEIVED: /say Server is saving and shutting down...')
    );
    const idxSave = stopLogs.findIndex((t) => t.includes('STDIN_RECEIVED: /save'));
    const idxStop = stopLogs.findIndex((t) => t.includes('STDIN_RECEIVED: /stop'));
    const idxClean = stopLogs.findIndex((t) => t.includes('Server shut down cleanly'));

    assert.ok(idxSay !== -1, 'Expected /say sent to stdin');
    assert.ok(idxSave !== -1, 'Expected /save sent to stdin');
    assert.ok(idxStop !== -1, 'Expected /stop sent to stdin');
    assert.ok(idxClean !== -1, 'Expected clean shutdown confirmation log');
    assert.ok(idxSay < idxSave && idxSave < idxStop && idxStop < idxClean, 'Expected strict /say -> /save -> /stop -> exit order');
    console.log('  PASS: Graceful stop executed /say -> /save -> /stop -> clean exit.');

    // 5. Safe Restart (start -> restart -> verify shutdown -> verify auto-relaunch with new PID)
    res = await fetchJson(`${baseUrl}/api/start`, { method: 'POST' });
    assert.strictEqual(res.status, 200);
    const preRestartPid = res.body.pid;
    assert.notStrictEqual(preRestartPid, firstPid);

    const restartLogStartIdx = logs.length;
    res = await fetchJson(`${baseUrl}/api/restart`, { method: 'POST' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.statusText, 'RESTARTING');

    // Wait for RESTARTING -> relaunch-wait -> ONLINE with a new PID
    await waitFor(async () => {
      const s = await fetchJson(`${baseUrl}/api/status`);
      return s.body.statusText === 'ONLINE' && s.body.online === true && s.body.pid !== preRestartPid;
    }, 6000, 'automatic relaunch with new PID after /api/restart');

    const postRestartStatus = (await fetchJson(`${baseUrl}/api/status`)).body;
    assert.ok(postRestartStatus.pid && postRestartStatus.pid !== preRestartPid);

    const restartLogs = logs.slice(restartLogStartIdx).map((l) => l.text);
    const rSay = restartLogs.findIndex((t) =>
      t.includes('STDIN_RECEIVED: /say Server is saving and shutting down...')
    );
    const rSave = restartLogs.findIndex((t) => t.includes('STDIN_RECEIVED: /save'));
    const rStop = restartLogs.findIndex((t) => t.includes('STDIN_RECEIVED: /stop'));
    const rWait = restartLogs.findIndex((t) => t.includes('before relaunching BarnesWorld_V2'));
    const rStarted = restartLogs.findIndex((t) => t.includes('AvorionServer started successfully'));

    assert.ok(
      rSay !== -1 && rSay < rSave && rSave < rStop && rStop < rWait && rWait < rStarted,
      'Expected strict /say -> /save -> /stop -> cooldown -> relaunch sequence'
    );
    console.log(`  PASS: Safe restart saved galaxy, exited PID ${preRestartPid}, and relaunched PID ${postRestartStatus.pid}.`);

    // 6. Verify frontend HTML is served at /
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.strictEqual(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Avorion Dedicated Server'));
    assert.ok(html.includes('Barnes World &bull; BarnesWorld_V2'));
    assert.ok(html.includes('avorion.rgfamily.app'));
    console.log('  PASS: Frontend dashboard HTML served properly.');

    // Cleanly stop server before closing bridge
    await fetchJson(`${baseUrl}/api/stop`, { method: 'POST' });
    await waitFor(async () => (await fetchJson(`${baseUrl}/api/status`)).body.statusText === 'OFFLINE', 5000, 'final stop');
  } finally {
    socket.close();
    await stopBridge(proc);
  }
}

async function runWatchdogTests() {
  console.log('\n[Test Suite 2] Watchdog SIGTERM & Forced SIGKILL Fallbacks...');

  // 2A: Server ignores /stop -> watchdog issues SIGTERM
  {
    const port = 33072;
    const { proc, baseUrl } = await launchBridge({ port, mockMode: 'hang-stop' });
    const logs = [];
    const socket = ioClient(baseUrl, { transports: ['websocket'] });
    socket.on('log', (entry) => logs.push(entry));

    try {
      await waitFor(() => socket.connected, 3000, 'socket connect (hang-stop)');
      await fetchJson(`${baseUrl}/api/start`, { method: 'POST' });
      await fetchJson(`${baseUrl}/api/stop`, { method: 'POST' });

      await waitFor(async () => {
        const s = await fetchJson(`${baseUrl}/api/status`);
        return s.body.statusText === 'OFFLINE';
      }, 5000, 'watchdog SIGTERM termination');

      assert.ok(
        logs.some((l) => l.text.includes('issuing SIGTERM')),
        'Expected watchdog to issue SIGTERM'
      );
      console.log('  PASS: Watchdog issued SIGTERM when server ignored /stop.');
    } finally {
      socket.close();
      await stopBridge(proc);
    }
  }

  // 2B: Server ignores /stop AND SIGTERM -> secondary timer issues forced SIGKILL
  {
    const port = 33073;
    const { proc, baseUrl } = await launchBridge({ port, mockMode: 'hang-sigterm' });
    const logs = [];
    const socket = ioClient(baseUrl, { transports: ['websocket'] });
    socket.on('log', (entry) => logs.push(entry));

    try {
      await waitFor(() => socket.connected, 3000, 'socket connect (hang-sigterm)');
      await fetchJson(`${baseUrl}/api/start`, { method: 'POST' });
      await fetchJson(`${baseUrl}/api/stop`, { method: 'POST' });

      await waitFor(async () => {
        const s = await fetchJson(`${baseUrl}/api/status`);
        return s.body.statusText === 'OFFLINE';
      }, 5000, 'forced SIGKILL termination');

      assert.ok(
        logs.some((l) => l.text.includes('issuing SIGTERM')),
        'Expected watchdog SIGTERM step'
      );
      assert.ok(
        logs.some((l) => l.text.includes('issuing forced kill')),
        'Expected secondary forced SIGKILL step'
      );
      console.log('  PASS: Secondary timer issued forced SIGKILL when server ignored SIGTERM.');
    } finally {
      socket.close();
      await stopBridge(proc);
    }
  }
}

(async () => {
  try {
    await runNormalAndRestartTests();
    await runWatchdogTests();
    console.log('\nALL VERIFICATION TESTS PASSED!');
    process.exit(0);
  } catch (err) {
    console.error('\nVERIFICATION FAILED:', err);
    process.exit(1);
  }
})();
