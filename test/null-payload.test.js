// Sonda de segurança: um cliente ANÔNIMO consegue derrubar o servidor mandando payload inválido?
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39875;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-probe-'));
const URL = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = () => fetch(URL).then(() => true).catch(() => false);

(async () => {
  let log = '';
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (log += d)); server.stderr.on('data', (d) => (log += d));
  let exited = null;
  server.on('exit', (c) => (exited = c));
  for (let i = 0; i < 50 && !(await alive()); i++) await wait(200);

  const casos = [
    ['login', null], ['register', null], ['resume', null], ['forgot-password', null], ['reset-with-token', null],
    ['message', null], ['join-text', null], ['join-voice', null], ['signal', null], ['media-state', null], ['speaking', null],
    ['update-profile', null], ['create-server', null], ['join-server', null], ['react', null], ['search', null],
  ];
  const s = io(URL, { transports: ['websocket'], reconnection: false });
  await new Promise((r) => s.on('connect', r));
  for (const [ev, payload] of casos) {
    if (exited !== null) break;
    s.emit(ev, payload, () => {});
    await wait(120);
    if (exited !== null) { console.log('SERVIDOR CAIU ao receber', ev, '= null'); break; }
  }
  await wait(300);
  console.log(exited === null ? 'servidor sobreviveu a todos os payloads nulos' : 'servidor MORREU (exit ' + exited + ')');
  if (exited !== null) console.log(log.split('\n').filter((l) => /TypeError|at /.test(l)).slice(0, 4).join('\n'));
  s.close(); server.kill();
  await wait(200);
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  process.exit(exited === null ? 0 : 1);
})();
