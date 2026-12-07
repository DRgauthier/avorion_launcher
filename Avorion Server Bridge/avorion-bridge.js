'use strict';

const path = require('path');
const http = require('http');
const { spawn, execFile } = require('child_process');
const express = require('express');
const cors = require('cors');
const { Server: SocketIOServer } = require('socket.io');

// ============================================================================
// Configuration
// ============================================================================

const PORT = parseInt(process.env.PORT || '3007', 10);
const SERVER_DIR = process.env.AVORION_DIR || 'C:\\avorionserver';
const SERVER_EXE =
  process.env.AVORION_EXE ||
  (process.env.AVORION_DIR
    ? path.join(process.env.AVORION_DIR, 'bin', 'AvorionServer.exe')
    : 'C:\\avorionserver\\bin\\AvorionServer.exe');

const DEFAULT_SERVER_ARGS = [
  '--server-name',
  'Barnes World',
  '--galaxy-name',
  'BarnesWorld_V2',
  '--admin',
  '76561198013152755',
];

function parseServerArgs() {
  if (!process.env.AVORION_ARGS) {
    return DEFAULT_SERVER_ARGS;
  }
  try {
    const parsed = JSON.parse(process.env.AVORION_ARGS);
    if (Array.isArray(parsed)) {
      return parsed.map(String);
    }
  } catch (err) {
    console.warn('[Bridge] Invalid AVORION_ARGS JSON, falling back to defaults:', err.message);
  }
  return DEFAULT_SERVER_ARGS;
}

const SERVER_ARGS = parseServerArgs();

const TIMINGS = {
  sayToSaveDelayMs: parseInt(process.env.DELAY_SAY_TO_SAVE_MS || '2000', 10),
  saveToStopDelayMs: parseInt(process.env.DELAY_SAVE_TO_STOP_MS || '3000', 10),
  watchdogTimeoutMs: parseInt(process.env.WATCHDOG_TIMEOUT_MS || '15000', 10),
  sigkillTimeoutMs: parseInt(process.env.SIGKILL_TIMEOUT_MS || '5000', 10),
  restartCooldownMs: parseInt(process.env.RESTART_COOLDOWN_MS || '3000', 10),
};

const MAX_LOG_HISTORY = 1000;
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

// ============================================================================
// Express & Socket.IO Setup
// ============================================================================

const app = express();
const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

app.use(cors());
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================================
// Server Lifecycle State
// ============================================================================

let avorionProcess = null;
let statusText = 'OFFLINE'; // "ONLINE" | "STOPPING" | "RESTARTING" | "OFFLINE"
let stage = null; // null | "announcing" | "saving" | "stopping" | "watchdog" | "terminating" | "relaunch-wait"
let stageMessage = '';
let serverStartedAt = null;
let restartRequested = false;
let isStarting = false;
let bridgeShuttingDown = false;

let logSequence = 0;
const logHistory = [];

const timers = {
  sayToSave: null,
  saveToStop: null,
  watchdog: null,
  sigkill: null,
  restartCooldown: null,
};

function clearShutdownTimers() {
  if (timers.sayToSave) {
    clearTimeout(timers.sayToSave);
    timers.sayToSave = null;
  }
  if (timers.saveToStop) {
    clearTimeout(timers.saveToStop);
    timers.saveToStop = null;
  }
  if (timers.watchdog) {
    clearTimeout(timers.watchdog);
    timers.watchdog = null;
  }
  if (timers.sigkill) {
    clearTimeout(timers.sigkill);
    timers.sigkill = null;
  }
}

function clearRestartTimer() {
  if (timers.restartCooldown) {
    clearTimeout(timers.restartCooldown);
    timers.restartCooldown = null;
  }
}

function isProcessAlive(proc = avorionProcess) {
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null);
}

function getStatusPayload() {
  const alive = isProcessAlive(avorionProcess);
  return {
    online: alive,
    statusText,
    pid: alive ? avorionProcess.pid : null,
    stage,
    stageMessage,
    startedAt: alive ? serverStartedAt : null,
  };
}

function broadcastStatus() {
  io.emit('status', getStatusPayload());
}

function appendLog(rawText, stream = 'stdout') {
  const cleaned = String(rawText).replace(ANSI_REGEX, '').replace(/\r$/, '');
  const entry = {
    id: ++logSequence,
    text: cleaned,
    stream,
    timestamp: new Date().toISOString(),
  };

  logHistory.push(entry);
  if (logHistory.length > MAX_LOG_HISTORY) {
    logHistory.splice(0, logHistory.length - MAX_LOG_HISTORY);
  }

  io.emit('log', entry);
  return entry;
}

function logBridge(message, stream = 'system') {
  console.log(`[Bridge] ${message}`);
  appendLog(`[Bridge] ${message}`, stream);
}

function writeStdin(proc, command) {
  if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
    return false;
  }
  const payload = command.endsWith('\n') ? command : `${command}\n`;
  proc.stdin.write(payload, 'utf8');
  return true;
}

function createLineEmitter(streamName) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        if (line.length > 0) {
          appendLog(line, streamName);
        }
      }
    },
    flush() {
      if (buffer.length > 0) {
        appendLog(buffer, streamName);
        buffer = '';
      }
    },
  };
}

// ============================================================================
// Process Launch & Clean 4-Stage Shutdown / Restart Protocol
// ============================================================================

function startServer({ fromRestart = false } = {}) {
  return new Promise((resolve, reject) => {
    if (isStarting || isProcessAlive(avorionProcess)) {
      const err = new Error('Avorion server is already running or starting.');
      err.statusCode = 409;
      return reject(err);
    }

    if (statusText === 'STOPPING') {
      const err = new Error('Cannot start server while a graceful shutdown is in progress.');
      err.statusCode = 409;
      return reject(err);
    }

    if (!fromRestart && statusText === 'RESTARTING') {
      const err = new Error('Server is currently in a restart cycle. Please wait for automatic relaunch.');
      err.statusCode = 409;
      return reject(err);
    }

    isStarting = true;
    clearRestartTimer();
    clearShutdownTimers();

    const argsPreview = SERVER_ARGS.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(' ');
    logBridge(`Launching Avorion Dedicated Server: "${SERVER_EXE}" ${argsPreview}`);
    logBridge(`Working directory: ${SERVER_DIR}`);

    let child;
    try {
      child = spawn(SERVER_EXE, SERVER_ARGS, {
        cwd: SERVER_DIR,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (spawnErr) {
      isStarting = false;
      statusText = 'OFFLINE';
      stage = null;
      stageMessage = '';
      restartRequested = false;
      broadcastStatus();
      logBridge(`Failed to spawn server process: ${spawnErr.message}`, 'stderr');
      spawnErr.statusCode = 500;
      return reject(spawnErr);
    }

    let settled = false;
    let closeHandled = false;
    const stdoutLines = createLineEmitter('stdout');
    const stderrLines = createLineEmitter('stderr');

    child.stdin.on('error', (err) => {
      // Prevent unhandled EPIPE if the server exits right as stdin is written.
      logBridge(`stdin stream warning: ${err.message}`, 'stderr');
    });

    child.stdout.on('data', (chunk) => stdoutLines.push(chunk));
    child.stderr.on('data', (chunk) => stderrLines.push(chunk));

    child.once('spawn', () => {
      isStarting = false;
      avorionProcess = child;
      statusText = 'ONLINE';
      stage = null;
      stageMessage = '';
      restartRequested = false;
      serverStartedAt = new Date().toISOString();

      logBridge(`AvorionServer started successfully (PID ${child.pid}) — Barnes World / BarnesWorld_V2.`);
      broadcastStatus();

      if (!settled) {
        settled = true;
        resolve(getStatusPayload());
      }
    });

    child.once('error', (err) => {
      isStarting = false;
      clearShutdownTimers();
      stdoutLines.flush();
      stderrLines.flush();

      if (avorionProcess === child) {
        avorionProcess = null;
      }
      statusText = 'OFFLINE';
      stage = null;
      stageMessage = '';
      serverStartedAt = null;
      restartRequested = false;

      logBridge(`Process error: ${err.message}`, 'stderr');
      broadcastStatus();

      if (!settled) {
        settled = true;
        err.statusCode = 500;
        reject(err);
      }
    });

    child.once('close', (code, signal) => {
      if (closeHandled) return;
      closeHandled = true;
      isStarting = false;

      stdoutLines.flush();
      stderrLines.flush();

      if (avorionProcess === child) {
        clearShutdownTimers();
        avorionProcess = null;
      }

      const wasStopping = statusText === 'STOPPING';
      const shouldRestart = restartRequested && !bridgeShuttingDown;
      serverStartedAt = null;

      const exitSummary = `code=${code === null ? 'null' : code}${signal ? `, signal=${signal}` : ''}`;

      if (shouldRestart) {
        statusText = 'RESTARTING';
        stage = 'relaunch-wait';
        const waitSec = (TIMINGS.restartCooldownMs / 1000).toFixed(
          TIMINGS.restartCooldownMs % 1000 === 0 ? 0 : 1
        );
        stageMessage = `Process exited (${exitSummary}). Relaunching in ${waitSec}s...`;
        logBridge(
          `Process terminated cleanly (${exitSummary}). Waiting ${waitSec}s before relaunching BarnesWorld_V2...`
        );
        broadcastStatus();

        timers.restartCooldown = setTimeout(async () => {
          timers.restartCooldown = null;
          if (bridgeShuttingDown) {
            restartRequested = false;
            statusText = 'OFFLINE';
            stage = null;
            stageMessage = '';
            broadcastStatus();
            return;
          }

          logBridge('Cooldown complete. Triggering automatic relaunch of BarnesWorld_V2...');
          try {
            await startServer({ fromRestart: true });
          } catch (err) {
            logBridge(`Automatic relaunch failed: ${err.message}`, 'stderr');
          }
        }, TIMINGS.restartCooldownMs);
        return;
      }

      restartRequested = false;
      statusText = 'OFFLINE';
      stage = null;
      stageMessage = '';

      if (wasStopping) {
        logBridge(`Server shut down cleanly (${exitSummary}). Galaxy state protected.`);
      } else if (code === 0) {
        logBridge(`Server exited cleanly (${exitSummary}).`);
      } else {
        logBridge(`Server process terminated unexpectedly (${exitSummary}).`, 'stderr');
      }

      broadcastStatus();
    });
  });
}

function forceKillProcess(targetProc) {
  if (!isProcessAlive(targetProc)) return;

  try {
    targetProc.kill('SIGKILL');
  } catch (err) {
    logBridge(`SIGKILL error: ${err.message}`, 'stderr');
  }

  if (process.platform === 'win32' && targetProc.pid) {
    execFile('taskkill', ['/PID', String(targetProc.pid), '/T', '/F'], (err) => {
      if (err && isProcessAlive(targetProc)) {
        logBridge(`taskkill fallback warning: ${err.message}`, 'stderr');
      }
    });
  }
}

/**
 * Executes the strict 4-stage non-corrupting shutdown sequence:
 *  1. Write `/say Server is saving and shutting down...\n`
 *  2. Wait 2s, write `/save\n`
 *  3. Wait 3s, write `/stop\n`
 *  4. Arm 15s watchdog -> SIGTERM -> forced SIGKILL if still unresponsive
 */
function initiateGracefulShutdown({ restart = false } = {}) {
  if (!isProcessAlive(avorionProcess)) {
    const err = new Error(
      restart
        ? 'Server is offline. Use Start Server to launch BarnesWorld_V2.'
        : 'Server is already offline.'
    );
    err.statusCode = 409;
    throw err;
  }

  if (statusText === 'STOPPING' || statusText === 'RESTARTING') {
    const err = new Error(`Server is already ${statusText.toLowerCase()}.`);
    err.statusCode = 409;
    throw err;
  }

  const targetProc = avorionProcess;
  restartRequested = Boolean(restart);
  statusText = restart ? 'RESTARTING' : 'STOPPING';
  stage = 'announcing';
  stageMessage = 'Stage 1/4: Announcing shutdown in-game (/say)...';
  broadcastStatus();

  const modeLabel = restart ? 'Safe Restart' : 'Graceful Stop';
  logBridge(`Initiating ${modeLabel} sequence for BarnesWorld_V2 (PID ${targetProc.pid})...`);

  // Stage 1: Announce to connected players
  const sayCmd = '/say Server is saving and shutting down...\n';
  if (writeStdin(targetProc, sayCmd)) {
    logBridge('Stage 1/4: Sent "/say Server is saving and shutting down..." to server stdin.');
  } else {
    logBridge('Stage 1/4: Unable to write /say to server stdin (stream closed).', 'stderr');
  }

  // Stage 2: Wait 2 seconds, then force-save galaxy sectors
  timers.sayToSave = setTimeout(() => {
    timers.sayToSave = null;
    if (avorionProcess !== targetProc || !isProcessAlive(targetProc)) return;

    stage = 'saving';
    stageMessage = 'Stage 2/4: Force-saving galaxy sectors to disk (/save)...';
    broadcastStatus();

    if (writeStdin(targetProc, '/save\n')) {
      logBridge('Stage 2/4: Sent "/save" — flushing galaxy sectors and player state to disk.');
    } else {
      logBridge('Stage 2/4: Unable to write /save to server stdin (stream closed).', 'stderr');
    }

    // Stage 3: Wait 3 seconds, then send native /stop
    timers.saveToStop = setTimeout(() => {
      timers.saveToStop = null;
      if (avorionProcess !== targetProc || !isProcessAlive(targetProc)) return;

      stage = 'stopping';
      stageMessage = 'Stage 3/4: Sending native /stop command...';
      broadcastStatus();

      if (writeStdin(targetProc, '/stop\n')) {
        logBridge('Stage 3/4: Sent "/stop" — awaiting native process exit.');
      } else {
        logBridge('Stage 3/4: Unable to write /stop to server stdin (stream closed).', 'stderr');
      }

      // Stage 4: Arm 15-second watchdog
      const watchdogSec = (TIMINGS.watchdogTimeoutMs / 1000).toFixed(
        TIMINGS.watchdogTimeoutMs % 1000 === 0 ? 0 : 1
      );
      stage = 'watchdog';
      stageMessage = `Stage 4/4: Waiting for clean exit (${watchdogSec}s watchdog)...`;
      broadcastStatus();
      logBridge(`Stage 4/4: Armed ${watchdogSec}s exit watchdog timer.`);

      timers.watchdog = setTimeout(() => {
        timers.watchdog = null;
        if (avorionProcess !== targetProc || !isProcessAlive(targetProc)) return;

        stage = 'terminating';
        stageMessage = 'Watchdog expired — sending SIGTERM...';
        broadcastStatus();
        logBridge(
          `Watchdog timeout (${watchdogSec}s) reached. Process did not exit after /stop; issuing SIGTERM.`,
          'stderr'
        );

        try {
          targetProc.kill('SIGTERM');
        } catch (err) {
          logBridge(`SIGTERM error: ${err.message}`, 'stderr');
        }

        // Secondary fallback: forced kill if SIGTERM is ignored
        const sigkillSec = (TIMINGS.sigkillTimeoutMs / 1000).toFixed(
          TIMINGS.sigkillTimeoutMs % 1000 === 0 ? 0 : 1
        );
        timers.sigkill = setTimeout(() => {
          timers.sigkill = null;
          if (avorionProcess !== targetProc || !isProcessAlive(targetProc)) return;

          stageMessage = 'Process unresponsive to SIGTERM — forcing termination...';
          broadcastStatus();
          logBridge(
            `Process still unresponsive ${sigkillSec}s after SIGTERM; issuing forced kill.`,
            'stderr'
          );
          forceKillProcess(targetProc);
        }, TIMINGS.sigkillTimeoutMs);
      }, TIMINGS.watchdogTimeoutMs);
    }, TIMINGS.saveToStopDelayMs);
  }, TIMINGS.sayToSaveDelayMs);

  return getStatusPayload();
}

// ============================================================================
// REST API Endpoints
// ============================================================================

app.get('/api/status', (_req, res) => {
  res.json(getStatusPayload());
});

app.post('/api/start', async (_req, res) => {
  try {
    const status = await startServer();
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message,
      ...getStatusPayload(),
    });
  }
});

app.post('/api/stop', (_req, res) => {
  try {
    const status = initiateGracefulShutdown({ restart: false });
    res.json({ ok: true, message: 'Graceful shutdown initiated.', ...status });
  } catch (err) {
    res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message,
      ...getStatusPayload(),
    });
  }
});

app.post('/api/restart', (_req, res) => {
  try {
    const status = initiateGracefulShutdown({ restart: true });
    res.json({ ok: true, message: 'Graceful restart initiated.', ...status });
  } catch (err) {
    res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message,
      ...getStatusPayload(),
    });
  }
});

app.post('/api/command', (req, res) => {
  const rawCommand = typeof req.body?.command === 'string' ? req.body.command : '';
  const trimmed = rawCommand.replace(/\r?\n$/, '');

  if (!trimmed.trim()) {
    return res.status(400).json({ ok: false, error: 'Command must be a non-empty string.' });
  }

  if (!isProcessAlive(avorionProcess) || statusText !== 'ONLINE') {
    return res.status(409).json({
      ok: false,
      error: `Cannot send command while server is ${statusText}.`,
      ...getStatusPayload(),
    });
  }

  const written = writeStdin(avorionProcess, trimmed);
  if (!written) {
    return res.status(500).json({
      ok: false,
      error: 'Failed to write to AvorionServer stdin.',
    });
  }

  appendLog(`> ${trimmed}`, 'cmd');
  return res.json({ ok: true, command: trimmed });
});

// ============================================================================
// Socket.IO Real-Time Streaming
// ============================================================================

io.on('connection', (socket) => {
  socket.emit('status', getStatusPayload());
  socket.emit('history', logHistory);
});

// ============================================================================
// Bridge Graceful Exit Protection
// ============================================================================

function handleBridgeSignal(signal) {
  if (bridgeShuttingDown) return;
  bridgeShuttingDown = true;
  clearRestartTimer();

  console.log(`[Bridge] Received ${signal}.`);

  if (isProcessAlive(avorionProcess)) {
    const proc = avorionProcess;
    proc.once('close', () => {
      server.close(() => process.exit(0));
    });

    if (statusText === 'ONLINE') {
      try {
        initiateGracefulShutdown({ restart: false });
      } catch (err) {
        console.error('[Bridge] Error during bridge shutdown:', err.message);
        forceKillProcess(proc);
      }
    }
    return;
  }

  server.close(() => process.exit(0));
}

process.on('SIGINT', () => handleBridgeSignal('SIGINT'));
process.on('SIGTERM', () => handleBridgeSignal('SIGTERM'));

// ============================================================================
// Start HTTP + WebSocket Server
// ============================================================================

server.listen(PORT, () => {
  logBridge(`Avorion Server Bridge listening on http://localhost:${PORT}`);
  logBridge(`Target server: ${SERVER_EXE} (cwd: ${SERVER_DIR})`);
});
