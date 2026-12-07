'use strict';

/**
 * Simulated AvorionServer.exe process for automated verification.
 * Reads stdin commands, logs galaxy save/stop actions, and supports
 * optional hang modes via MOCK_MODE ("normal" | "hang-stop" | "hang-sigterm").
 */

const readline = require('readline');

const mode = process.env.MOCK_MODE || 'normal';
const args = process.argv.slice(2);

console.log(`Avorion server 2.5.4 starting...`);
console.log(`Received args: ${JSON.stringify(args)}`);
console.log(`Working directory: ${process.cwd()}`);
console.log(`Galaxy "BarnesWorld_V2" loaded successfully.`);
console.log(`Server startup complete. Listening on UDP/TCP 27000.`);

if (mode === 'hang-sigterm') {
  process.on('SIGTERM', () => {
    console.log('[MockAvorion] Ignoring SIGTERM (simulating wedged server)');
  });
}

const rl = readline.createInterface({
  input: process.stdin,
  terminal: false,
});

rl.on('line', (line) => {
  const cmd = line.trim();
  console.log(`[MockAvorion] STDIN_RECEIVED: ${cmd}`);

  if (cmd.startsWith('/say ')) {
    console.log(`<Server> ${cmd.slice(5)}`);
  } else if (cmd === '/save') {
    console.log('Triggered saving of all server data...');
    console.log('Galaxy BarnesWorld_V2 saved cleanly to disk.');
  } else if (cmd === '/stop') {
    if (mode === 'normal') {
      console.log('Shutting down Avorion server cleanly...');
      setTimeout(() => {
        console.log('Server stopped.');
        process.exit(0);
      }, 100);
    } else {
      console.log(`[MockAvorion] Ignoring /stop (mode=${mode})`);
    }
  } else if (cmd === '/players') {
    console.log('Online players (1): Barnes');
  } else if (cmd === '/stderr-test') {
    console.error('Simulated stderr warning message');
  }
});

setInterval(() => {
  // Keep mock server alive until cleanly stopped or killed
}, 60000);
