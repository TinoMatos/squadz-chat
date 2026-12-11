const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { app, BrowserWindow, Menu, Tray, desktopCapturer, ipcMain, screen, session, shell } = require('electron');

// Endereço do servidor do Azilado Chat (dá para sobrescrever com a variável AZILADO_URL)
const SERVER_URL = process.env.AZILADO_URL || 'https://www.squadzgg.com.br';

// o Chrome liga a codificação de vídeo na placa (D3D12) por configuração remota, que o Electron não recebe;
// sem isso a transmissão é codificada no processador (OpenH264) e não passa de ~30 fps em 1080p com jogo aberto.
// A placa só é usada no H264 Main/High, que o site já pede primeiro (veja H264_PROFILE_ORDER no app.js)
app.commandLine.appendSwitch('enable-features', 'D3D12VideoEncodeAccelerator,MediaFoundationH264CbpEncoding');
// com o jogo em tela cheia por cima, o Chrome trata a janela como escondida e baixa a prioridade da página,
// que é onde a tela é capturada e codificada; o jogo leva o processador e a transmissão perde quadros.
// O backgroundThrottling: false da janela só cuida dos timers, não disso
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// A página (captura da tela e WebRTC) e o processo da placa de vídeo (codificador) disputam com o jogo;
// com prioridade normal, o jogo levava e a transmissão caía de fps. Um degrau acima já basta, sem
// atrapalhar o jogo (alta ou tempo real tirariam processador dele)
function raisePriority() {
  for (const { pid, type } of app.getAppMetrics()) {
    if (type !== 'Tab' && type !== 'GPU') continue;
    try { os.setPriority(pid, os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch {}
  }
}

let win = null;
let tray = null;
let quitting = false; // fechar no X só esconde; só sai de verdade pelo "Sair" do ícone
// janela escolhida pelo botão "Transmitir jogo", sem passar pelo seletor. screen: transmite o monitor
// onde ela está (com o som só dela), para jogos cuja janela o Windows para de entregar imagem
let pendingShare = null; // { id, screen }

// ---------- detecção de jogo aberto ----------
// Um programa conta como jogo se estiver numa pasta de loja/launcher de jogos ou se o título
// da janela bater com a lista de jogos conhecidos.
const GAME_FOLDERS = [
  '\\steamapps\\common\\', '\\epic games\\', '\\riot games\\', '\\battle.net\\', '\\gog galaxy\\games\\',
  '\\xboxgames\\', '\\ubisoft game launcher\\games\\', '\\ea games\\', '\\electronic arts\\',
  '\\grinding gear games\\', '\\roblox\\', '\\amazon games\\library\\',
];
const GAME_TITLES = /path of exile|new world|aion|lineage|throne and liberty|black desert|blade & soul|ragnarok|maplestory|dota 2|league of legends|counter-strike|valorant|fortnite|minecraft|grand theft auto|roblox|apex legends|overwatch|rocket league|genshin|elden ring|lost ark|world of warcraft|diablo|pubg|rainbow six|terraria|valheim|albion online|tibia|call of duty|warzone|the sims|battlefield|euro truck|ea sports fc|marvel rivals|deadlock|cyberpunk|baldur's gate|helldivers/i;
const NOT_GAMES = /^(azilado chat|electron|chrome|msedge|firefox|opera|brave|explorer|code|discord|steam|steamwebhelper|epicgameslauncher|riotclientservices|battle\.net|eadesktop|galaxyclient|lagofast|exitlag|noping|wtfast|obs64|obs32|msiafterburner|rtss|nvidia.*|taskmgr|mmc|regedit|cmd|powershell|windowsterminal|wt|devenv|textinputhost|applicationframehost|systemsettings)$/i;

function listWindowsWithProcess() {
  const script =
    'Get-Process | Where-Object { $_.MainWindowTitle } | ' +
    'Select-Object ProcessName, Path, MainWindowTitle | ConvertTo-Json -Compress';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err || !stdout.trim()) return resolve([]);
        try {
          const data = JSON.parse(stdout);
          resolve(Array.isArray(data) ? data : [data]);
        } catch {
          resolve([]);
        }
      });
  });
}

async function detectGame() {
  if (process.platform !== 'win32') return null;
  const procs = await listWindowsWithProcess();
  const candidates = procs.filter((p) => !NOT_GAMES.test(p.ProcessName || ''));
  const isKnownGame = (p) => {
    const folder = (p.Path || '').toLowerCase();
    return GAME_FOLDERS.some((f) => folder.includes(f)) || GAME_TITLES.test(p.MainWindowTitle);
  };
  // jogos com antitrapaça rodam como administrador e o Windows esconde a pasta deles;
  // vêm depois dos jogos reconhecidos, porque também pegam outros programas de administrador
  const games = [...candidates.filter(isKnownGame), ...candidates.filter((p) => !p.Path && !isKnownGame(p))];
  if (!games.length) return null;

  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: 0, height: 0 },
    fetchWindowIcons: true,
  });
  for (const game of games) {
    const source = sources.find((s) => s.name === game.MainWindowTitle);
    if (source) {
      return {
        id: source.id,
        name: game.MainWindowTitle.trim(),
        icon: source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.toDataURL() : null,
      };
    }
  }
  return null;
}

// ---------- iniciar com o Windows ----------
// Instalador: o app liga e desliga sozinho, e abre minimizado ao lado do relógio.
// Microsoft Store: o pacote não pode gravar isso. O manifesto declara a tarefa (build/appx-startup.xml), desligada,
// e quem liga é a pessoa nas configurações do Windows.
const LOGIN_ITEM = { args: ['--hidden'] };
const fromOurSite = (e) => {
  try { return new URL(e.senderFrame.url).origin === new URL(SERVER_URL).origin; } catch { return false; }
};
const autoStartState = () => (process.windowsStore
  ? { store: true }
  : { store: false, enabled: app.getLoginItemSettings(LOGIN_ITEM).openAtLogin });

ipcMain.handle('autostart:get', (e) => (fromOurSite(e) ? autoStartState() : null));
ipcMain.handle('autostart:set', (e, enabled) => {
  if (!fromOurSite(e) || typeof enabled !== 'boolean' || process.windowsStore) return null;
  app.setLoginItemSettings({ ...LOGIN_ITEM, openAtLogin: enabled });
  return autoStartState();
});
ipcMain.handle('autostart:open-settings', (e) => {
  if (fromOurSite(e)) shell.openExternal('ms-settings:startupapps');
});

ipcMain.handle('game:detect', () => detectGame().catch(() => null));
ipcMain.handle('game:prepare-share', (_e, id, opts) => {
  pendingShare = typeof id === 'string' ? { id, screen: opts?.screen === true } : null;
});

// ---------- seletor de tela ----------
// Janela para escolher qual tela/janela compartilhar (o Electron não tem seletor próprio no Windows)
async function pickSource() {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
  });
  return new Promise((resolve) => {
    let chosen = null;
    const picker = new BrowserWindow({
      parent: win,
      modal: true,
      width: 780,
      height: 540,
      title: 'Compartilhar tela',
      autoHideMenuBar: true,
      backgroundColor: '#313338',
      icon: path.join(__dirname, 'icon.png'),
      webPreferences: { preload: path.join(__dirname, 'picker-preload.js') },
    });
    ipcMain.handleOnce('picker:sources', () =>
      sources.map((s) => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL() })));
    ipcMain.once('picker:choose', (_e, id) => {
      chosen = sources.find((s) => s.id === id) || null;
      picker.close();
    });
    picker.on('closed', () => {
      ipcMain.removeHandler('picker:sources');
      ipcMain.removeAllListeners('picker:choose');
      resolve(chosen);
    });
    picker.loadFile('picker.html');
  });
}

// onde a janela está, em pixels reais (o app-audio.exe pergunta ao Windows)
function windowRect(sourceId) {
  const hwnd = /^window:(\d+):/.exec(sourceId)?.[1];
  if (!hwnd) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(APP_AUDIO_EXE, ['--rect', hwnd], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      const [x, y, width, height] = String(stdout || '').trim().split(' ').map(Number);
      resolve(err || !(width > 0) ? null : { x, y, width, height });
    });
  });
}

// monitor onde está a janela do jogo; sem saber, o principal
async function screenOfWindow(windowId) {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  let displayId = String(screen.getPrimaryDisplay().id);
  const rect = await windowRect(windowId);
  if (rect) {
    try { displayId = String(screen.getDisplayMatching(screen.screenToDipRect(null, rect)).id); } catch {}
  }
  return sources.find((s) => s.display_id === displayId) || sources[0] || null;
}

// usa a janela do jogo se ela foi escolhida pelo botão "Transmitir"; senão abre o seletor.
// audioFrom: janela de onde vem o som, quando o vídeo é o monitor dela
async function chooseSource() {
  if (pendingShare) {
    const { id, screen: wholeScreen } = pendingShare;
    pendingShare = null;
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
    const source = sources.find((s) => s.id === id);
    if (source && !wholeScreen) return { source };
    if (source) {
      const monitor = await screenOfWindow(id).catch(() => null);
      if (monitor) return { source: monitor, audioFrom: id };
    }
  }
  return { source: await pickSource() };
}

// ---------- som só do programa transmitido ----------
// O Electron só sabe capturar o som do Windows inteiro ('loopback'): o vídeo aberto no navegador vazava
// na transmissão do jogo. Ao transmitir uma janela, o app-audio.exe captura só o som do processo dela
// (e dos filhos) e o áudio chega à página por IPC; tela inteira continua com o som do sistema
const APP_AUDIO_EXE = app.isPackaged
  ? path.join(process.resourcesPath, 'app-audio.exe')
  : path.join(__dirname, 'app-audio.exe');
let appAudio = null; // { proc, frame }

function stopAppAudio() {
  if (!appAudio) return;
  const { proc } = appAudio;
  appAudio = null;
  try { proc.stdin.end(); } catch {}
  setTimeout(() => { try { proc.kill(); } catch {} }, 1000);
}

// liga a captura da janela; responde false se o Windows não suportar (antes do 21H2) ou der erro,
// e aí a transmissão volta a usar o som do sistema
function startAppAudio(sourceId, frame) {
  stopAppAudio();
  const hwnd = /^window:(\d+):/.exec(sourceId)?.[1];
  if (process.platform !== 'win32' || !hwnd) return Promise.resolve(false);
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(APP_AUDIO_EXE, [hwnd], { windowsHide: true });
    } catch {
      return resolve(false);
    }
    const current = { proc, frame };
    let leftover = Buffer.alloc(0);
    let started = false;
    const finish = (ok) => {
      if (started) return;
      started = true;
      clearTimeout(timer);
      if (ok) appAudio = current;
      else try { proc.kill(); } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 3000);
    proc.on('error', () => finish(false));
    proc.on('exit', () => {
      finish(false);
      if (appAudio === current) appAudio = null;
    });
    proc.stderr.on('data', (d) => {
      if (/^ok/m.test(d.toString())) finish(true);
      else if (/erro/.test(d.toString())) console.warn('app-audio:', d.toString().trim());
    });
    proc.stdout.on('data', (chunk) => {
      if (appAudio !== current) return;
      // manda só quadros inteiros (4 bytes: 2 canais de 16 bits)
      const data = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      const whole = data.length - (data.length % 4);
      leftover = data.subarray(whole);
      if (!whole) return;
      try { frame.send('app-audio:data', data.subarray(0, whole)); } catch { stopAppAudio(); }
    });
  });
}

const sameFrame = (a, b) => !!a && !!b && a.processId === b.processId && a.routingId === b.routingId;
ipcMain.handle('app-audio:active', (e) => !!appAudio && sameFrame(appAudio.frame, e.senderFrame));
ipcMain.handle('app-audio:stop', (e) => {
  if (appAudio && sameFrame(appAudio.frame, e.senderFrame)) stopAppAudio();
});

// ---------- apertar para falar com o jogo em primeiro plano ----------
// A página só vê a tecla com a janela do Squadz em foco. O ptt-hook.exe escuta o Windows inteiro, mas só a
// tecla escolhida, e só responde "d"/"u" (apertou/soltou). Roda só enquanto a pessoa está numa sala de voz
// com o apertar para falar ligado.
const PTT_EXE = app.isPackaged
  ? path.join(process.resourcesPath, 'ptt-hook.exe')
  : path.join(__dirname, 'ptt-hook.exe');
let ptt = null; // { proc, frame, command }

// KeyboardEvent.code (o que a página guarda) -> código virtual do Windows
function pttCommand(code) {
  if (code === 'Mouse3') return 'mouse 1'; // lateral de trás
  if (code === 'Mouse4') return 'mouse 2'; // lateral da frente
  let m;
  if ((m = /^Key([A-Z])$/.exec(code))) return 'key ' + m[1].charCodeAt(0);
  if ((m = /^Digit(\d)$/.exec(code))) return 'key ' + (0x30 + Number(m[1]));
  if ((m = /^Numpad(\d)$/.exec(code))) return 'key ' + (0x60 + Number(m[1]));
  if ((m = /^F(\d{1,2})$/.exec(code)) && m[1] >= 1 && m[1] <= 24) return 'key ' + (0x6f + Number(m[1]));
  const vk = {
    Space: 0x20, Tab: 0x09, CapsLock: 0x14, Enter: 0x0d, Backspace: 0x08, Escape: 0x1b,
    ShiftLeft: 0xa0, ShiftRight: 0xa1, ControlLeft: 0xa2, ControlRight: 0xa3, AltLeft: 0xa4, AltRight: 0xa5,
    Backquote: 0xc0, Minus: 0xbd, Equal: 0xbb, BracketLeft: 0xdb, BracketRight: 0xdd, Backslash: 0xdc,
    Semicolon: 0xba, Quote: 0xde, Comma: 0xbc, Period: 0xbe, Slash: 0xbf, IntlBackslash: 0xe2, IntlRo: 0xc1,
    Insert: 0x2d, Delete: 0x2e, Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22,
    ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28, Pause: 0x13, ScrollLock: 0x91, ContextMenu: 0x5d,
    NumpadAdd: 0x6b, NumpadSubtract: 0x6d, NumpadMultiply: 0x6a, NumpadDivide: 0x6f, NumpadDecimal: 0x6e, NumpadComma: 0xc2,
  }[code];
  return vk ? 'key ' + vk : null;
}

function stopPtt() {
  if (!ptt) return;
  const { proc } = ptt;
  ptt = null;
  try { proc.stdin.end(); } catch {}
  setTimeout(() => { try { proc.kill(); } catch {} }, 1000);
}

function watchPtt(code, frame) {
  const command = pttCommand(String(code || ''));
  if (process.platform !== 'win32' || !command) return stopPtt();
  if (ptt && sameFrame(ptt.frame, frame)) {
    if (ptt.command !== command) ptt.proc.stdin.write(command + '\n');
    ptt.command = command;
    return;
  }
  stopPtt();
  let proc;
  try {
    proc = spawn(PTT_EXE, [], { windowsHide: true });
  } catch {
    return;
  }
  const current = { proc, frame, command };
  ptt = current;
  proc.on('error', () => { if (ptt === current) ptt = null; });
  proc.on('exit', () => { if (ptt === current) ptt = null; });
  proc.stderr.on('data', (d) => console.warn('ptt-hook:', d.toString().trim()));
  proc.stdin.write(command + '\n');
  proc.stdout.on('data', (chunk) => {
    if (ptt !== current) return;
    for (const c of chunk.toString()) {
      if (c !== 'd' && c !== 'u') continue;
      try { frame.send('ptt:change', c === 'd'); } catch { stopPtt(); }
    }
  });
}

ipcMain.handle('app:version', () => ({ version: app.getVersion(), store: !!process.windowsStore }));
ipcMain.on('ptt:watch', (e, code) => watchPtt(code, e.senderFrame));
ipcMain.on('ptt:stop', (e) => { if (ptt && sameFrame(ptt.frame, e.senderFrame)) stopPtt(); });
app.on('will-quit', stopPtt);

// só abre endereços web: um link "file:" ou de protocolo estranho numa mensagem poderia rodar programa no PC
function openInBrowser(url) {
  try {
    if (['http:', 'https:'].includes(new URL(url).protocol)) shell.openExternal(url);
  } catch {}
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 500,
    title: 'Squadz',
    backgroundColor: '#313338',
    icon: path.join(__dirname, 'icon.png'),
    show: false,
    // escondido ao lado do relógio, a voz e o detector de fala continuam no ritmo normal
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  // ligou junto com o Windows: fica só ao lado do relógio até a pessoa abrir
  win.once('ready-to-show', () => {
    if (!process.argv.includes('--hidden')) win.show();
  });

  // como no Discord: o X deixa o app rodando ao lado do relógio
  let warned = false;
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!warned && tray) {
      warned = true;
      tray.displayBalloon({
        title: 'Squadz',
        content: 'O Squadz continua aberto aqui. Para fechar de vez, clique com o botão direito no ícone e escolha Sair.',
        iconType: 'info',
      });
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    // "Separar" uma transmissão: janela normal, com minimizar, maximizar e tela cheia
    if (url === 'about:blank') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1280,
          height: 720,
          minWidth: 320,
          minHeight: 180,
          autoHideMenuBar: true,
          backgroundColor: '#000000',
          icon: path.join(__dirname, 'icon.png'),
          webPreferences: { backgroundThrottling: false },
        },
      };
    }
    // links e imagens abrem no navegador padrão
    openInBrowser(url);
    return { action: 'deny' };
  });

  // a janela nunca sai do site do Squadz (é ela que tem acesso à detecção de jogo); links de fora vão para o navegador
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file:') || new URL(url).origin === new URL(SERVER_URL).origin) return;
    e.preventDefault();
    openInBrowser(url);
  });

  // recarregou ou a página caiu: a captura do som da janela não tem mais para quem mandar
  win.webContents.on('did-navigate', stopAppAudio);
  win.webContents.on('render-process-gone', stopAppAudio);

  // servidor fora do ar ou sem internet: mostra tela para tentar de novo
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (isMainFrame && code !== -3) win.loadFile('offline.html', { query: { url: SERVER_URL } });
  });

  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5') win.webContents.reloadIgnoringCache();
    if (input.key === 'F12') win.webContents.toggleDevTools();
  });

  // sempre busca a página nova no servidor, para atualizações do site chegarem sem reinstalar
  win.loadURL(SERVER_URL, { extraHeaders: 'pragma: no-cache\n' });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);

    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      chooseSource().then(async ({ source, audioFrom }) => {
        stopAppAudio();
        if (!source) return callback({});
        if (!request.audioRequested) return callback({ video: source });
        // janela: só o som dela (veja startAppAudio); a página pega o áudio por window.aziladoDesktop.appAudio
        if (await startAppAudio(audioFrom || source.id, request.frame || win.webContents.mainFrame)) return callback({ video: source });
        callback({ video: source, audio: 'loopback' });
      });
    });

    createWindow();
    createTray();
    raisePriority();
    setInterval(raisePriority, 10000); // a página e o processo da placa podem ser recriados
  });

  app.on('before-quit', () => (quitting = true));
  app.on('window-all-closed', () => app.quit());
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ícone ao lado do relógio: clique abre, botão direito tem o "Sair"
function createTray() {
  tray = new Tray(path.join(__dirname, 'icon.png'));
  tray.setToolTip('Squadz');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir Squadz', click: showWindow },
    { type: 'separator' },
    { label: 'Sair', click: () => app.quit() },
  ]));
  tray.on('click', showWindow);
}
