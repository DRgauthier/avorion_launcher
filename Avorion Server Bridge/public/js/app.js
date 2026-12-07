(() => {
  'use strict';

  const MAX_DOM_LINES = 1000;
  const MAX_CMD_HISTORY = 50;
  const SERVER_ADDRESS = 'avorion.rgfamily.app';

  // DOM References
  const els = {
    socketDot: document.getElementById('socket-dot'),
    socketLabel: document.getElementById('socket-label'),
    statusBadge: document.getElementById('status-badge'),
    statusText: document.getElementById('status-text'),
    pidBadge: document.getElementById('pid-badge'),
    uptimeDisplay: document.getElementById('uptime-display'),

    btnCopyAddress: document.getElementById('btn-copy-address'),
    iconCopy: document.getElementById('icon-copy'),
    iconCheck: document.getElementById('icon-check'),
    copyAddressLabel: document.getElementById('copy-address-label'),

    btnStart: document.getElementById('btn-start'),
    btnStop: document.getElementById('btn-stop'),
    btnRestart: document.getElementById('btn-restart'),
    iconRestart: document.getElementById('icon-restart'),
    spinnerRestart: document.getElementById('spinner-restart'),
    labelRestart: document.getElementById('label-restart'),
    feedback: document.getElementById('action-feedback'),

    stageBanner: document.getElementById('stage-banner'),
    stageMessage: document.getElementById('stage-message'),
    stageSteps: document.getElementById('stage-steps'),
    stepRelaunch: document.getElementById('step-relaunch'),

    consoleViewport: document.getElementById('console-viewport'),
    consoleEmpty: document.getElementById('console-empty'),
    consoleLineCount: document.getElementById('console-line-count'),
    toggleAutoscroll: document.getElementById('toggle-autoscroll'),
    btnClearConsole: document.getElementById('btn-clear-console'),
    btnJumpBottom: document.getElementById('btn-jump-bottom'),

    commandForm: document.getElementById('command-form'),
    commandInputWrap: document.getElementById('command-input-wrap'),
    commandInput: document.getElementById('command-input'),
    btnSendCommand: document.getElementById('btn-send-command'),
  };

  // Client State
  let currentStatus = {
    online: false,
    statusText: 'OFFLINE',
    pid: null,
    stage: null,
    stageMessage: '',
    startedAt: null,
  };
  let requestInFlight = false;
  let lastLogId = 0;
  let lineCount = 0;
  let feedbackTimer = null;
  let copyTimer = null;
  let uptimeInterval = null;
  let userPausedScroll = false;
  let scrollRafId = null;

  const commandHistory = [];
  let commandHistoryIndex = -1;

  // ==========================================================================
  // Helpers
  // ==========================================================================

  function setHidden(el, shouldHide) {
    if (!el) return;
    el.toggleAttribute('hidden', Boolean(shouldHide));
  }

  function showFeedback(message, tone = 'info', durationMs = 4500) {
    if (feedbackTimer) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
    els.feedback.textContent = message;
    els.feedback.dataset.tone = tone;
    if (durationMs > 0 && message) {
      feedbackTimer = setTimeout(() => {
        els.feedback.textContent = '';
        delete els.feedback.dataset.tone;
        feedbackTimer = null;
      }, durationMs);
    }
  }

  function formatTime(isoString) {
    try {
      const d = isoString ? new Date(isoString) : new Date();
      return d.toLocaleTimeString([], {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      return '--:--:--';
    }
  }

  function formatUptime(startedAtIso) {
    if (!startedAtIso) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(startedAtIso)) / 1000));
    const hrs = String(Math.floor(diffSec / 3600)).padStart(2, '0');
    const mins = String(Math.floor((diffSec % 3600) / 60)).padStart(2, '0');
    const secs = String(diffSec % 60).padStart(2, '0');
    return `${hrs}:${mins}:${secs}`;
  }

  function syncUptimeTicker() {
    if (uptimeInterval) {
      clearInterval(uptimeInterval);
      uptimeInterval = null;
    }

    if (currentStatus.online && currentStatus.startedAt) {
      setHidden(els.uptimeDisplay, false);
      els.uptimeDisplay.textContent = `Uptime ${formatUptime(currentStatus.startedAt)}`;
      uptimeInterval = setInterval(() => {
        if (!currentStatus.online || !currentStatus.startedAt) {
          setHidden(els.uptimeDisplay, true);
          clearInterval(uptimeInterval);
          uptimeInterval = null;
          return;
        }
        els.uptimeDisplay.textContent = `Uptime ${formatUptime(currentStatus.startedAt)}`;
      }, 1000);
    } else {
      setHidden(els.uptimeDisplay, true);
      els.uptimeDisplay.textContent = '';
    }
  }

  function classifyLogTone(entry) {
    if (entry.stream === 'stderr') return 'stderr';
    if (entry.stream === 'system') return 'system';
    if (entry.stream === 'cmd') return 'cmd';

    const text = entry.text || '';
    if (/\b(ERROR|FATAL|EXCEPTION|CRASH)\b/i.test(text)) return 'error';
    if (/\b(WARN|WARNING)\b/i.test(text)) return 'warn';
    return 'stdout';
  }

  function isNearBottom() {
    const vp = els.consoleViewport;
    return vp.scrollHeight - vp.scrollTop - vp.clientHeight <= 40;
  }

  function scrollToBottom() {
    userPausedScroll = false;
    els.consoleViewport.scrollTop = els.consoleViewport.scrollHeight;
    setHidden(els.btnJumpBottom, true);
  }

  function scheduleScrollToBottom() {
    if (scrollRafId !== null) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null;
      if (els.toggleAutoscroll.checked && !userPausedScroll) {
        scrollToBottom();
      }
    });
  }

  function updateLineCounter() {
    els.consoleLineCount.textContent = `${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`;
  }

  function appendLogLine(entry) {
    if (typeof entry.id === 'number') {
      if (entry.id <= lastLogId) return;
      lastLogId = entry.id;
    }

    if (!els.consoleEmpty.hasAttribute('hidden')) {
      setHidden(els.consoleEmpty, true);
    }

    const row = document.createElement('div');
    const tone = classifyLogTone(entry);
    row.className = `av-log av-log--${tone}`;

    const timeEl = document.createElement('span');
    timeEl.className = 'av-log__time';
    timeEl.textContent = formatTime(entry.timestamp);

    const textEl = document.createElement('span');
    textEl.className = 'av-log__text';
    textEl.textContent = entry.text;

    row.appendChild(timeEl);
    row.appendChild(textEl);
    els.consoleViewport.appendChild(row);
    lineCount += 1;

    // Trim oldest lines to keep DOM lightweight
    while (lineCount > MAX_DOM_LINES) {
      const firstLog = els.consoleViewport.querySelector('.av-log');
      if (!firstLog) break;
      firstLog.remove();
      lineCount -= 1;
    }

    updateLineCounter();

    if (els.toggleAutoscroll.checked && !userPausedScroll) {
      scheduleScrollToBottom();
    } else if (!isNearBottom()) {
      setHidden(els.btnJumpBottom, false);
    }
  }

  // ==========================================================================
  // Status & Stage Progress Rendering
  // ==========================================================================

  const STAGE_ORDER = ['announcing', 'saving', 'stopping', 'watchdog', 'relaunch-wait'];

  function renderStageBanner(status) {
    const isTransitioning = status.statusText === 'STOPPING' || status.statusText === 'RESTARTING';
    setHidden(els.stageBanner, !isTransitioning);
    if (!isTransitioning) return;

    const isRestart = status.statusText === 'RESTARTING';
    els.stageSteps.dataset.mode = isRestart ? 'restart' : 'stop';
    setHidden(els.stepRelaunch, !isRestart);
    els.stageMessage.textContent =
      status.stageMessage ||
      (isRestart ? 'Executing safe restart cycle...' : 'Executing safe shutdown sequence...');

    const normalizedStage = status.stage === 'terminating' ? 'watchdog' : status.stage;
    const activeIdx = STAGE_ORDER.indexOf(normalizedStage);

    els.stageSteps.querySelectorAll('.av-step').forEach((stepEl) => {
      const stepKey = stepEl.dataset.step;
      const idx = STAGE_ORDER.indexOf(stepKey);
      if (activeIdx === -1) {
        stepEl.dataset.state = 'pending';
      } else if (idx < activeIdx) {
        stepEl.dataset.state = 'done';
      } else if (idx === activeIdx) {
        stepEl.dataset.state = 'active';
      } else {
        stepEl.dataset.state = 'pending';
      }
    });
  }

  function renderStatus(status) {
    const prevState = currentStatus.statusText;
    currentStatus = { ...currentStatus, ...status };
    const state = currentStatus.statusText || (currentStatus.online ? 'ONLINE' : 'OFFLINE');

    // Automatically clear or update in-progress feedback when a cycle finishes
    if (prevState === 'STOPPING' && state === 'OFFLINE') {
      showFeedback('Server shut down cleanly — galaxy state saved.', 'success', 4500);
    } else if (prevState === 'RESTARTING' && state === 'ONLINE') {
      showFeedback(`Server restarted cleanly (PID ${currentStatus.pid}).`, 'success', 4500);
    }

    els.statusBadge.dataset.status = state;
    els.statusText.textContent = state;

    if (currentStatus.pid) {
      setHidden(els.pidBadge, false);
      els.pidBadge.textContent = `PID ${currentStatus.pid}`;
    } else {
      setHidden(els.pidBadge, true);
      els.pidBadge.textContent = 'PID —';
    }

    const isOffline = state === 'OFFLINE';
    const isOnline = state === 'ONLINE';
    const isRestarting = state === 'RESTARTING';

    els.btnStart.disabled = requestInFlight || !isOffline;
    els.btnStop.disabled = requestInFlight || !isOnline;
    els.btnRestart.disabled = requestInFlight || !isOnline;

    els.btnRestart.dataset.spinning = isRestarting ? 'true' : 'false';
    setHidden(els.iconRestart, isRestarting);
    setHidden(els.spinnerRestart, !isRestarting);
    els.labelRestart.textContent = isRestarting ? 'Restarting...' : 'Restart Server';

    const canSendCommand = isOnline;
    els.commandInput.disabled = !canSendCommand;
    els.btnSendCommand.disabled = !canSendCommand;
    els.commandInputWrap.dataset.disabled = canSendCommand ? 'false' : 'true';
    els.commandInput.placeholder = canSendCommand
      ? 'Type an admin command (e.g. /save, /players, /say Hello)...'
      : `Server is ${state} — commands available when ONLINE...`;

    renderStageBanner(currentStatus);
    syncUptimeTicker();
  }

  function setSocketState(state, label) {
    els.socketDot.dataset.state = state;
    els.socketLabel.textContent = label;
  }

  // ==========================================================================
  // API Helpers
  // ==========================================================================

  async function callApi(endpoint, body = null) {
    const options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    };
    if (body !== null) {
      options.body = JSON.stringify(body);
    }

    const res = await fetch(endpoint, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  async function fetchInitialStatus() {
    try {
      const res = await fetch('/api/status');
      if (!res.ok) return;
      const data = await res.json();
      renderStatus(data);
    } catch {
      // Socket.IO will sync status once connected
    }
  }

  // ==========================================================================
  // Event Handlers
  // ==========================================================================

  els.btnStart.addEventListener('click', async () => {
    if (requestInFlight) return;
    requestInFlight = true;
    renderStatus(currentStatus);
    showFeedback('Launching Avorion Dedicated Server (BarnesWorld_V2)...', 'info', 0);

    try {
      const data = await callApi('/api/start');
      renderStatus(data);
      showFeedback(`Server started (PID ${data.pid}).`, 'success');
    } catch (err) {
      showFeedback(err.message, 'error', 6000);
    } finally {
      requestInFlight = false;
      renderStatus(currentStatus);
    }
  });

  els.btnStop.addEventListener('click', async () => {
    if (requestInFlight) return;
    requestInFlight = true;
    renderStatus(currentStatus);
    showFeedback('Initiating safe 4-stage shutdown (/say -> /save -> /stop)...', 'warn', 0);

    try {
      const data = await callApi('/api/stop');
      renderStatus(data);
      showFeedback('Graceful shutdown in progress — galaxy sectors saving safely.', 'warn', 0);
    } catch (err) {
      showFeedback(err.message, 'error', 6000);
    } finally {
      requestInFlight = false;
      renderStatus(currentStatus);
    }
  });

  els.btnRestart.addEventListener('click', async () => {
    if (requestInFlight) return;
    requestInFlight = true;
    renderStatus(currentStatus);
    showFeedback('Initiating safe restart cycle (save, stop, wait 3s, relaunch)...', 'warn', 0);

    try {
      const data = await callApi('/api/restart');
      renderStatus(data);
      showFeedback('Safe restart active — server will relaunch automatically.', 'warn', 0);
    } catch (err) {
      showFeedback(err.message, 'error', 6000);
    } finally {
      requestInFlight = false;
      renderStatus(currentStatus);
    }
  });

  els.btnCopyAddress.addEventListener('click', async () => {
    let copied = false;
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(SERVER_ADDRESS);
        copied = true;
      } catch {
        copied = false;
      }
    }

    if (!copied) {
      const temp = document.createElement('textarea');
      temp.value = SERVER_ADDRESS;
      temp.setAttribute('readonly', '');
      temp.style.position = 'fixed';
      temp.style.opacity = '0';
      document.body.appendChild(temp);
      temp.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
      document.body.removeChild(temp);
    }

    if (!copied) {
      showFeedback('Could not copy automatically — select address manually.', 'error');
      return;
    }

    if (copyTimer) clearTimeout(copyTimer);
    els.btnCopyAddress.dataset.copied = 'true';
    els.btnCopyAddress.setAttribute('aria-label', `Copied ${SERVER_ADDRESS} to clipboard`);
    setHidden(els.iconCopy, true);
    setHidden(els.iconCheck, false);
    els.copyAddressLabel.textContent = 'Copied!';

    copyTimer = setTimeout(() => {
      els.btnCopyAddress.dataset.copied = 'false';
      els.btnCopyAddress.setAttribute('aria-label', `Copy server address ${SERVER_ADDRESS}`);
      setHidden(els.iconCopy, false);
      setHidden(els.iconCheck, true);
      els.copyAddressLabel.textContent = 'Copy';
      copyTimer = null;
    }, 2000);
  });

  els.btnClearConsole.addEventListener('click', () => {
    els.consoleViewport.querySelectorAll('.av-log').forEach((node) => node.remove());
    lineCount = 0;
    userPausedScroll = false;
    updateLineCounter();
    setHidden(els.consoleEmpty, false);
    setHidden(els.btnJumpBottom, true);
  });

  els.toggleAutoscroll.addEventListener('change', () => {
    if (els.toggleAutoscroll.checked) {
      scrollToBottom();
    }
  });

  els.btnJumpBottom.addEventListener('click', () => {
    scrollToBottom();
  });

  els.consoleViewport.addEventListener('scroll', () => {
    if (isNearBottom()) {
      userPausedScroll = false;
      setHidden(els.btnJumpBottom, true);
    } else if (lineCount > 0) {
      userPausedScroll = true;
      setHidden(els.btnJumpBottom, false);
    }
  });

  els.commandForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const command = els.commandInput.value.trim();
    if (!command) return;

    if (commandHistory[commandHistory.length - 1] !== command) {
      commandHistory.push(command);
      if (commandHistory.length > MAX_CMD_HISTORY) {
        commandHistory.shift();
      }
    }
    commandHistoryIndex = commandHistory.length;
    els.commandInput.value = '';

    try {
      await callApi('/api/command', { command });
    } catch (err) {
      showFeedback(err.message, 'error', 5000);
    }
  });

  els.commandInput.addEventListener('keydown', (event) => {
    if (commandHistory.length === 0) return;

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (commandHistoryIndex > 0) {
        commandHistoryIndex -= 1;
      } else {
        commandHistoryIndex = 0;
      }
      els.commandInput.value = commandHistory[commandHistoryIndex] || '';
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (commandHistoryIndex < commandHistory.length - 1) {
        commandHistoryIndex += 1;
        els.commandInput.value = commandHistory[commandHistoryIndex] || '';
      } else {
        commandHistoryIndex = commandHistory.length;
        els.commandInput.value = '';
      }
    }
  });

  // ==========================================================================
  // Socket.IO Connection
  // ==========================================================================

  const socket = io({
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });

  socket.on('connect', () => {
    setSocketState('connected', 'Live Stream');
  });

  socket.on('disconnect', () => {
    setSocketState('disconnected', 'Disconnected');
  });

  socket.io.on('reconnect_attempt', () => {
    setSocketState('reconnecting', 'Reconnecting...');
  });

  socket.on('status', (payload) => {
    renderStatus(payload);
  });

  socket.on('history', (entries) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      appendLogLine(entry);
    }
    if (els.toggleAutoscroll.checked) {
      scrollToBottom();
    }
  });

  socket.on('log', (entry) => {
    appendLogLine(entry);
  });

  // Bootstrap initial status
  fetchInitialStatus();
})();
