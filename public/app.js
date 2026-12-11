const socket = io();
const $ = (id) => document.getElementById(id);

// o servidor manda a lista completa ao entrar (com TURN, se estiver configurado); esta é a reserva
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];

let myId = null;
let myName = '';
let myProfile = null; // { id, name, color, avatar, role }
let myRole = 'membro';
let channels = { text: [], voice: [] }; // [{ id, name, serverId, afk? }] de todos os meus servidores
let servers = []; // [{ id, name, role, main?, ownerId?, invite?, members? }]
const SERVER_KEY = 'azilado-servidor';
let currentServer = 1;
try { currentServer = Number(localStorage.getItem(SERVER_KEY)) || 1; } catch {}
const lastTextByServer = {}; // volta para o último canal aberto ao trocar de servidor
let inDms = false; // a tela de mensagens diretas está aberta (em vez de um servidor)
let dmWith = null; // userId da conversa privada aberta
let dmConversations = []; // [{ userId, name, color, avatar, lastTime, lastAuthor }]
let dmDraft = null; // conversa nova que ainda não tem mensagens
let afkChannel = null; // id da sala AFK
let currentText = null;  // id do canal de texto aberto
let currentVoice = null; // id da sala de voz conectada
let voiceState = {};
let micStream = null;  // microfone original, usado para medir o volume
let sendStream = null; // cópia do microfone enviada aos outros (ligada só durante a fala)
let screenStream = null;
let muted = false;
const peers = new Map(); // peerId -> { pc, polite, makingOffer, ignoreOffer, senders: { screen: [], camera: [] } }
const messagesByChannel = {};

// ---------- utilidades ----------
// ícones de microfone e fone; as versões "off" ficam riscadas em vermelho, como no Discord
const MIC_PATH = '<rect x="9" y="2.5" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>';
const HEADSET_PATH = '<path d="M4 16v-4a8 8 0 0 1 16 0v4"/><rect x="3" y="14" width="4.5" height="7" rx="1.5"/><rect x="16.5" y="14" width="4.5" height="7" rx="1.5"/>';
const SLASH = '<path class="slash" d="M3.5 3.5l17 17"/>';
const svgIcon = (inner, size, off) =>
  `<svg class="ui-icon${off ? ' off' : ''}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" ` +
  `stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}${off ? SLASH : ''}</svg>`;
const ICONS = {
  mic: (size = 20) => svgIcon(MIC_PATH, size, false),
  micOff: (size = 20) => svgIcon(MIC_PATH, size, true),
  headset: (size = 20) => svgIcon(HEADSET_PATH, size, false),
  headsetOff: (size = 20) => svgIcon(HEADSET_PATH, size, true),
};
function avatar(name, color, cls = '', image = null) {
  const el = document.createElement('div');
  el.className = 'avatar ' + cls;
  paintAvatar(el, name, color, image);
  return el;
}

function paintAvatar(el, name, color, image) {
  el.style.background = image ? `${color} center / cover no-repeat url("${image}")` : color;
  el.textContent = image ? '' : (name[0] || '?').toUpperCase();
}

function showMe(user) {
  myProfile = user;
  myName = user.name;
  $('me-name').textContent = user.name;
  paintAvatar($('me-avatar'), user.name, user.color, user.avatar);
}

function linkify(text) {
  const frag = document.createDocumentFragment();
  const parts = text.split(/(https?:\/\/[^\s]+)/g);
  for (const p of parts) {
    if (/^https?:\/\//.test(p)) {
      const a = document.createElement('a');
      a.href = p; a.textContent = p; a.target = '_blank'; a.rel = 'noopener';
      frag.appendChild(a);
    } else frag.appendChild(document.createTextNode(p));
  }
  return frag;
}

// ids dos vídeos do YouTube citados na mensagem (youtube.com/watch, youtu.be, shorts...)
function youtubeIds(text) {
  const ids = [];
  for (const link of text.match(/https?:\/\/[^\s]+/g) || []) {
    let url;
    try { url = new URL(link); } catch { continue; }
    const host = url.hostname.replace(/^(www|m|music)\./, '');
    let id = null;
    if (host === 'youtu.be') id = url.pathname.slice(1);
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      id = url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
    }
    if (id && /^[\w-]{11}$/.test(id) && !ids.some((v) => v.id === id)) ids.push({ id, short: url.pathname.startsWith('/shorts/') });
  }
  return ids.slice(0, 3);
}

// prévia do vídeo; ao clicar, ele toca ali mesmo no chat
const YT_ORIGIN = 'https://www.youtube-nocookie.com';
const YT_VOLUME_KEY = 'azilado-volume-youtube';
let ytVolume = 100;
try { ytVolume = Number(localStorage.getItem(YT_VOLUME_KEY) ?? 100); } catch {}

// comando para o player do YouTube (precisa do enablejsapi=1 na URL)
function ytCommand(frame, func, args = []) {
  frame.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), YT_ORIGIN);
}

// Shorts ficam em pé, como no app do YouTube
function youtubeEmbed(id, short = false) {
  const wrap = document.createElement('div');
  wrap.className = 'yt-wrap' + (short ? ' short' : '');
  const box = document.createElement('div');
  box.className = 'yt-embed';
  const thumb = document.createElement('img');
  // a miniatura do Shorts vem deitada com faixas pretas; cortada no meio (object-fit) ela fica em pé
  thumb.src = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  thumb.alt = '';
  thumb.loading = 'lazy';
  const play = document.createElement('div');
  play.className = 'yt-play';
  box.append(thumb, play);
  wrap.appendChild(box);
  box.onclick = () => {
    const frame = document.createElement('iframe');
    frame.src = `${YT_ORIGIN}/embed/${id}?autoplay=1&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`;
    frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
    frame.allowFullscreen = true;
    // o player demora a ficar pronto depois de carregar; repete o volume algumas vezes
    frame.onload = () => [0, 800, 2000, 4000].forEach((ms) => setTimeout(() => ytCommand(frame, 'setVolume', [ytVolume]), ms));
    box.replaceChildren(frame);
    box.onclick = null;
    box.classList.add('playing');
    wrap.appendChild(youtubeVolume(frame));
  };
  return wrap;
}

// barra de volume própria: a do YouTube fica minúscula quando o vídeo é pequeno
function youtubeVolume(frame) {
  const bar = document.createElement('label');
  bar.className = 'yt-volume';
  bar.title = 'Volume do vídeo';
  const slider = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: 100, value: ytVolume });
  const value = Object.assign(document.createElement('span'), { textContent: ytVolume + '%' });
  slider.oninput = () => {
    ytVolume = Number(slider.value);
    value.textContent = ytVolume + '%';
    try { localStorage.setItem(YT_VOLUME_KEY, String(ytVolume)); } catch {}
    ytCommand(frame, 'setVolume', [ytVolume]);
    if (ytVolume > 0) ytCommand(frame, 'unMute');
  };
  bar.append('🔊', slider, value);
  return bar;
}

function formatTime(t) {
  const d = new Date(t);
  return d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

// ---------- login / cadastro ----------
const TOKEN_KEY = 'chatjogo-token';
let registerMode = false;
let myUserId = null;

function getToken() {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}
function setToken(token) {
  try { token ? localStorage.setItem(TOKEN_KEY, token) : localStorage.removeItem(TOKEN_KEY); } catch {}
}

$('login-switch').onclick = (e) => {
  e.preventDefault();
  registerMode = !registerMode;
  $('login-title').textContent = registerMode ? 'Criar uma conta' : 'Bem-vindo de volta!';
  $('login-sub').textContent = registerMode ? 'Escolha um nome de usuário, seu email e uma senha' : 'Entre com sua conta';
  $('login-email-field').classList.toggle('hidden', !registerMode);
  $('login-email').required = registerMode;
  $('login-submit').textContent = registerMode ? 'Registrar' : 'Entrar';
  $('login-switch-text').textContent = registerMode ? 'Já tem uma conta?' : 'Precisa de uma conta?';
  $('login-switch').textContent = registerMode ? 'Entrar' : 'Registre-se';
  $('login-pass').autocomplete = registerMode ? 'new-password' : 'current-password';
  $('login-forgot').classList.toggle('hidden', registerMode);
  $('login-error').textContent = '';
};

$('login-forgot').onclick = async (e) => {
  e.preventDefault();
  const email = await dialog({
    title: 'Esqueceu a senha?',
    text: 'Digite o email da sua conta e enviaremos um link para criar uma nova senha. Se a sua conta não tem email, peça para um admin redefinir a senha.',
    value: '',
    okLabel: 'Enviar link',
  });
  if (!email) return;
  socket.emit('forgot-password', { email }, (res) => {
    if (!res.ok) return alertBox(res.error || 'Não foi possível enviar o email');
    dialog({
      title: 'Confira seu email',
      text: `Se ${email} estiver cadastrado, você vai receber um link em alguns minutos. Olhe também a caixa de spam.`,
      okLabel: 'OK',
    });
  });
};

// link do email de recuperação: guarda o código e tira da barra de endereço
let resetToken = new URLSearchParams(location.search).get('reset');
if (resetToken) history.replaceState(null, '', location.pathname);

function showReset() {
  $('app').classList.add('hidden');
  $('waiting').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('login-form').classList.add('hidden');
  $('reset-form').classList.remove('hidden');
  $('reset-pass').focus();
}

function closeReset() {
  resetToken = null;
  $('reset-form').classList.add('hidden');
  $('login-form').classList.remove('hidden');
}

$('reset-cancel').onclick = (e) => {
  e.preventDefault();
  closeReset();
  showLogin();
};

$('reset-form').addEventListener('submit', (e) => {
  e.preventDefault();
  $('reset-submit').disabled = true;
  socket.emit('reset-with-token', { token: resetToken, password: $('reset-pass').value }, (res) => {
    $('reset-submit').disabled = false;
    if (!res.ok) return ($('reset-error').textContent = res.error || 'Não foi possível trocar a senha');
    $('reset-pass').value = '';
    closeReset();
    onLoggedIn(res);
  });
});

// ---------- baixar o app (Windows, Android, iPhone) ----------
// Dentro do app do Windows, ou com o site já aberto como app instalado (PWA ou o app do Android),
// não faz sentido oferecer o download.
const isElectron = navigator.userAgent.includes('Electron');
const isInstalledApp = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
  || document.referrer.startsWith('android-app://');
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/i.test(navigator.userAgent);
if (isElectron || isInstalledApp) $('download-pc').remove();
else {
  // o botão do aparelho da pessoa vem primeiro e destacado
  const mine = isIOS ? 'download-ios' : isAndroid ? 'download-android' : 'download-windows';
  $(mine).classList.add('mine');
  $(mine).parentElement.prepend($(mine));
  if (isIOS || isAndroid) $('download-pc').querySelector('.download-exe').classList.add('hidden');
  const showSteps = (id) => {
    for (const s of ['download-ios-steps', 'download-android-steps']) $(s).classList.toggle('hidden', s !== id || !$(s).classList.contains('hidden'));
  };
  $('download-ios').onclick = (e) => {
    e.preventDefault();
    $('download-ios-open').classList.toggle('hidden', isIOS);
    showSteps('download-ios-steps');
  };
  // o download segue normal; só mostra como instalar
  $('download-android').addEventListener('click', () => {
    if ($('download-android-steps').classList.contains('hidden')) showSteps('download-android-steps');
  });
  fetch('/download/version').then((r) => r.json()).then(({ version }) => {
    if (version) $('download-version').textContent = ` · v${version}`;
  }).catch(() => {});
}

// service worker: é o que deixa instalar o site como app no celular (não guarda o site em cache)
if ('serviceWorker' in navigator && !isElectron) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

$('toggle-pass').onclick = () => {
  const input = $('login-pass');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('toggle-pass').classList.toggle('on', show);
  $('toggle-pass').title = $('toggle-pass').ariaLabel = show ? 'Esconder senha' : 'Mostrar senha';
  input.focus();
};

$('login-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const username = $('login-name').value.trim();
  const password = $('login-pass').value;
  const email = $('login-email').value.trim();
  $('login-submit').disabled = true;
  socket.emit(registerMode ? 'register' : 'login', { username, email, password }, (res) => {
    $('login-submit').disabled = false;
    if (!res.ok) {
      $('login-error').textContent = res.error || 'Não foi possível entrar';
      return;
    }
    $('login-pass').value = '';
    onLoggedIn(res);
  });
});

function onLoggedIn({ token, id, user, channels, servers, iceServers: ice, pending, invitedTo, voiceRequest }) {
  if (pending) {
    setToken(token);
    return showWaiting(user, invitedTo);
  }
  $('waiting').classList.add('hidden');
  if (ice?.length) iceServers = ice;
  $('music-mic').classList.toggle('hidden', !voiceRequest || !window.MediaRecorder);
  setToken(token);
  myId = id;
  myUserId = user.id;
  setRole(user.role);
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  showMe(user);
  setServers(servers);
  setChannels(channels, true);
  refreshDms();
}

// myRole é o cargo no Azilado Chat (é ele que deixa criar servidores)
function setRole(role) {
  myRole = role;
  const main = servers.find((s) => s.main);
  if (main) main.role = role;
  document.body.classList.toggle('can-manage', canManage());
}

const serverRole = (id = currentServer) => servers.find((s) => s.id === id)?.role ?? null;

// mods e admins do servidor aberto veem os botões de criar sala
function canManage() {
  return ['admin', 'mod'].includes(serverRole());
}

// canais do servidor aberto
const here = (list) => list.filter((c) => c.serverId === currentServer);
const serverOfChannel = (id) => [...channels.text, ...channels.voice].find((c) => c.id === id)?.serverId;
const serverName = (id) => servers.find((s) => s.id === id)?.name ?? '';

// canal de instruções: só leitura, sem caixa de texto
const isGuideText = (id) => !!channels.text.find((c) => c.id === id)?.guide;
const guideByChannel = {};

const channelName = (id) => [...channels.text, ...channels.voice].find((c) => c.id === id)?.name ?? '';

function setChannels(list, rejoin = false) {
  channels = list;
  afkChannel = list.voice.find((c) => c.afk)?.id ?? null;
  renderTextChannels();
  renderVoiceChannels();
  if (currentVoice) $('voice-name').textContent = `${channelName(currentVoice)} / ${serverName(serverOfChannel(currentVoice))}`;
  if (inDms) {
    if (rejoin && dmWith) socket.emit('join-dm', dmWith);
    return;
  }
  // continua no canal aberto se ele ainda existir (ex.: depois de reconectar ou de renomear)
  if (here(list.text).some((c) => c.id === currentText)) {
    $('channel-title').textContent = channelName(currentText);
    $('msg-input').placeholder = `Conversar em #${channelName(currentText)}`;
    if (rejoin) socket.emit('join-text', currentText);
  } else openServerText();
}

// abre o último canal de texto usado nesse servidor, ou o primeiro
function openServerText() {
  const list = here(channels.text);
  const last = list.find((c) => c.id === lastTextByServer[currentServer]);
  joinText((last ?? list[0])?.id);
}

// ---------- servidores ----------
function setServers(list) {
  servers = list;
  // saí do servidor aberto ou ele foi excluído: volta para o Azilado Chat
  if (!servers.some((s) => s.id === currentServer)) currentServer = servers[0]?.id ?? 1;
  renderServers();
  showServer();
}

socket.on('servers', setServers);

const initials = (name) => name.split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 3).toUpperCase();

function renderServers() {
  hideServerTip(); // o ícone embaixo do mouse pode estar sendo trocado
  renderWaitingSection();
  const nav = $('server-list');
  nav.innerHTML = '';
  $('dm-home').classList.toggle('active', inDms);
  for (const s of servers) {
    const el = document.createElement('div');
    el.className = 'server-icon' + (s.id === currentServer && !inDms ? ' active' : '');
    el.dataset.tip = s.name;
    el.setAttribute('aria-label', s.name);
    if (!(s.id === currentServer && !inDms) && [...unreadByChannel.keys()].some((id) => serverOfChannel(id) === s.id)) {
      el.classList.add('has-unread');
    }
    if (s.main || s.icon) {
      const img = document.createElement('img');
      img.src = s.icon || 'server-azilado.png';
      img.alt = '';
      el.appendChild(img);
    } else el.textContent = initials(s.name);
    const waiting = waitingUsers.filter((u) => u.serverId === s.id).length;
    if (waiting) {
      const badge = Object.assign(document.createElement('span'), { className: 'dm-badge', textContent: waiting });
      badge.title = 'Na sala de espera';
      el.appendChild(badge);
    }
    el.onclick = () => switchServer(s.id);
    el.oncontextmenu = (e) => serverMenu(e, s);
    nav.appendChild(el);
  }
}

function showServer() {
  if (inDms) return showDms();
  $('server-channels').classList.remove('hidden');
  $('dm-section').classList.add('hidden');
  document.querySelector('.main-header .hash').textContent = '#';
  $('msg-form').classList.toggle('hidden', isGuideText(currentText));
  $('server-name').textContent = serverName(currentServer);
  document.body.classList.toggle('can-manage', canManage());
  renderTextChannels();
  renderVoiceChannels();
  renderMemberLists();
  if (!here(channels.text).some((c) => c.id === currentText)) openServerText();
}

// a sala de voz continua conectada ao trocar de servidor, como no Discord
function switchServer(id) {
  if (id === currentServer && !inDms) return;
  inDms = false;
  currentServer = id;
  try { localStorage.setItem(SERVER_KEY, String(id)); } catch {}
  renderServers();
  showServer();
}

$('add-server').onclick = (e) => {
  const items = [];
  if (myRole === 'admin') items.push({ label: 'Criar servidor', action: createServer });
  items.push({ label: 'Entrar com convite', action: joinServer });
  showMenu(e, items);
};

async function createServer() {
  const name = await dialog({ title: 'Criar servidor', value: '', okLabel: 'Criar' });
  if (!name) return;
  socket.emit('create-server', { name }, (res) => {
    showActionError(res);
    if (res?.ok) switchServer(res.id);
  });
}

async function joinServer() {
  const code = await dialog({
    title: 'Entrar em um servidor',
    text: 'Digite o código de convite que te passaram.',
    value: '',
    okLabel: 'Entrar',
  });
  if (!code) return;
  socket.emit('join-server', code, (res) => {
    showActionError(res);
    if (res?.ok) switchServer(res.id);
  });
}

function showInvite(s) {
  navigator.clipboard?.writeText(s.invite).catch(() => {});
  dialog({
    title: `Convidar para ${s.name}`,
    text: s.main
      ? 'Passe esse código para quem você quer chamar (já foi copiado). A pessoa cria a conta e digita o código na sala de espera; depois é só um moderador liberar.'
      : 'Passe esse código para quem você quer chamar (já foi copiado). Conta nova digita o código na sala de espera e um moderador libera. Quem já está no Squadz clica no + da barra da esquerda e escolhe "Entrar com convite".',
    value: s.invite,
    okLabel: 'OK',
  });
}

function changeServerIcon(s) {
  const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp' });
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    const image = { type: file.type, data: await file.arrayBuffer() };
    socket.emit('set-server-icon', { id: s.id, image }, showActionError);
  };
  input.click();
}

async function renameServer(s) {
  const name = await dialog({ title: 'Renomear servidor', value: s.name });
  if (name && name !== s.name) socket.emit('rename-server', { id: s.id, name }, showActionError);
}

async function deleteServer(s) {
  const ok = await dialog({
    title: 'Excluir servidor',
    text: `Excluir ${s.name}? Todos os canais e mensagens dele serão apagados, e todo mundo sai dele.`,
    okLabel: 'Excluir',
    danger: true,
  });
  if (ok) socket.emit('delete-server', s.id, showActionError);
}

async function leaveServer(s) {
  const ok = await dialog({
    title: 'Sair do servidor',
    text: `Sair de ${s.name}? Para voltar, você vai precisar de um convite.`,
    okLabel: 'Sair',
    danger: true,
  });
  if (ok) socket.emit('leave-server', s.id, showActionError);
}

function serverMenu(e, s) {
  const items = [];
  if (s.invite) items.push({ label: 'Convidar pessoas', action: () => showInvite(s) });
  if (s.role === 'admin') items.push({ label: 'Renomear servidor', action: () => renameServer(s) });
  if (s.role === 'admin') items.push({ label: 'Banidos…', action: () => showBans(e, s) });
  if (s.role === 'admin') items.push({ label: 'Registro de moderação…', action: () => showModLog(s) });
  if (s.role === 'admin') {
    items.push({ label: 'Mudar foto do servidor', action: () => changeServerIcon(s) });
    if (s.icon) {
      items.push({
        label: s.main ? 'Voltar para a foto padrão' : 'Tirar foto',
        action: () => socket.emit('set-server-icon', { id: s.id, image: null }, showActionError),
      });
    }
  }
  if (!s.main && s.role === 'admin') items.push({ separator: true }, { label: 'Excluir servidor', danger: true, action: () => deleteServer(s) });
  else if (!s.main) items.push({ separator: true }, { label: 'Sair do servidor', danger: true, action: () => leaveServer(s) });
  showMenu(e, items);
}

socket.on('channels', (list) => setChannels(list));

// nome do servidor ao passar o mouse no ícone (o "title" do navegador demora a aparecer)
const serverTip = Object.assign(document.createElement('div'), { className: 'server-tip hidden', role: 'tooltip' });
document.body.appendChild(serverTip);
function hideServerTip() { serverTip.classList.add('hidden'); }
document.querySelector('.servers').addEventListener('mouseover', (e) => {
  const icon = e.target.closest('.server-icon');
  if (!icon?.dataset.tip) return hideServerTip();
  const box = icon.getBoundingClientRect();
  serverTip.textContent = icon.dataset.tip;
  serverTip.style.left = `${box.right + 10}px`;
  serverTip.style.top = `${box.top + box.height / 2}px`;
  serverTip.classList.remove('hidden');
});
document.querySelector('.servers').addEventListener('mouseleave', hideServerTip);

function showLogin() {
  $('app').classList.add('hidden');
  $('waiting').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('login-name').focus();
}

// Ao conectar (ou reconectar depois de queda/reinício do servidor), tenta retomar a sessão
socket.on('connect', () => {
  if (resetToken) return showReset();
  const token = getToken();
  if (!token) return showLogin();
  socket.emit('resume', token, (res) => {
    if (res.ok) {
      onLoggedIn(res);
      const r = rejoinVoice;
      rejoinVoice = null;
      if (r && Date.now() - r.at < 60000 && !currentVoice) joinVoice(r.id).catch(() => {});
    } else {
      rejoinVoice = null;
      setToken(null);
      showLogin();
    }
  });
});

// sala de voz de onde a conexão caiu; volta sozinho se o socket reconectar em até 60s
let rejoinVoice = null;
const REJOIN_KEY = 'azilado-voltar-para-sala';
try { // veio de uma recarga automática: volta para a sala em que estava
  rejoinVoice = JSON.parse(sessionStorage.getItem(REJOIN_KEY));
  sessionStorage.removeItem(REJOIN_KEY);
} catch {}

// ---------- atualização automática ----------
// Depois de um deploy o app reconecta, mas continuaria com o código antigo até alguém recarregar. A versão vem do
// servidor a cada conexão: a primeira é a desta página, e uma diferente quer dizer que tem versão nova
let appVersion = null;
let newVersion = null;

// recarregar agora faria a pessoa perder algo? Espera ela acabar
function busyForReload() {
  // os campos do login continuam preenchidos, escondidos, depois de entrar: só contam com a tela à vista
  const onLogin = !$('login').classList.contains('hidden');
  const typing = ['msg-input', 'search-input', 'music-input', 'waiting-invite', 'reset-pass', ...(onLogin ? ['login-name', 'login-email', 'login-pass'] : [])]
    .some((id) => $(id)?.value);
  return typing || !!resetToken || !!pendingImage || !!screenStream || !!cameraStream
    || !!document.querySelector('.msg-edit, .overlay.modal:not(.hidden)');
}

function reloadForNewVersion() {
  if (busyForReload()) return setTimeout(reloadForNewVersion, 2000);
  try {
    // o mesmo aviso não recarrega duas vezes, para nunca virar um loop
    if (sessionStorage.getItem('azilado-recarregou-para') === newVersion) return;
    sessionStorage.setItem('azilado-recarregou-para', newVersion);
    const room = currentVoice ? { id: currentVoice, at: Date.now() } : rejoinVoice;
    if (room) sessionStorage.setItem(REJOIN_KEY, JSON.stringify(room));
  } catch {}
  location.reload();
}

socket.on('app-version', (version) => {
  appVersion ||= version;
  if (version === appVersion || newVersion) return;
  newVersion = version;
  reloadForNewVersion();
});
socket.on('disconnect', (reason) => {
  console.log('[socket] desconectado:', reason);
  // as conexões de voz dependem do servidor: encerra localmente (sem avisar, o socket está morto)
  if (currentVoice) {
    rejoinVoice = { id: currentVoice, at: Date.now() };
    leaveVoice({ offline: true });
  }
});

$('btn-logout').onclick = async () => {
  const ok = await dialog({ title: 'Sair da conta?', text: 'Tem certeza que deseja deslogar?', okLabel: 'Sim, sair', danger: true, ask: true });
  if (!ok) return;
  if (currentVoice) leaveVoice();
  closeProfile();
  socket.emit('logout', getToken());
  setToken(null);
  myId = myUserId = null;
  currentText = null;
  inDms = false;
  dmWith = dmDraft = null;
  dmConversations = [];
  setWaitingUsers([]);
  showLogin();
};

// ---------- sala de espera ----------
// quem espera: o servidor não manda nada do Squadz até um moderador liberar
function showWaiting(user, invitedTo) {
  $('app').classList.add('hidden');
  $('login').classList.add('hidden');
  $('waiting-name').textContent = user.name;
  setWaitingInvite(invitedTo);
  $('waiting').classList.remove('hidden');
}

// com o convite enviado, o campo some e fica só o aviso de que falta a aprovação
function setWaitingInvite(server, error = '') {
  $('waiting-invite-form').classList.toggle('hidden', !!server);
  $('waiting-text').textContent = server
    ? `Seu convite para ${server} foi enviado. Aguardando a aprovação de um moderador; quando ele liberar, esta tela abre o Squadz sozinha.`
    : 'Digite o código de convite que te passaram. Depois, um moderador daquele servidor libera a sua entrada.';
  $('waiting-invite-status').textContent = error;
  $('waiting-invite-status').classList.toggle('hidden', !error);
}

// o convite não libera sozinho: só avisa o moderador daquele servidor
$('waiting-invite-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('waiting-invite').value.trim();
  if (!code) return;
  $('waiting-invite-submit').disabled = true;
  socket.emit('use-invite', code, (res) => {
    $('waiting-invite-submit').disabled = false;
    if (!res?.ok) return setWaitingInvite(null, res?.error || 'Não foi possível usar esse convite');
    $('waiting-invite').value = '';
    setWaitingInvite(res.server);
  });
});
socket.on('invite-refused', () => setWaitingInvite(null, 'Sua entrada nesse servidor foi recusada.'));

// a sessão já vale: recarregar entra direto, com tudo que a conta passou a poder ver
socket.on('approved', () => location.reload());
// a senha foi trocada em outro lugar: esta sessão não vale mais
socket.on('session-ended', () => {
  setToken(null);
  location.reload();
});
// ficou sem nenhum servidor: o servidor já tirou o acesso, e recarregar cai na tela de espera
socket.on('access-changed', () => location.reload());

$('waiting-logout').onclick = () => {
  socket.emit('logout', getToken());
  setToken(null);
  showLogin();
};

// moderadores e admins: a fila de quem está esperando
let waitingUsers = [];

function setWaitingUsers(list) {
  waitingUsers = list;
  renderServers();
}

// cada servidor mostra só quem digitou o convite dele; nos outros fica o número no ícone
function renderWaitingSection() {
  const list = inDms ? [] : waitingUsers.filter((u) => u.serverId === currentServer);
  $('waiting-section').classList.toggle('hidden', !list.length);
  $('waiting-title').textContent = `Sala de espera (${list.length})`;
  $('waiting-list').replaceChildren(...list.map(waitingRow));
}

function waitingRow(u) {
  const li = document.createElement('li');
  li.className = 'waiting-row';
  li.dataset.user = u.id;
  const name = Object.assign(document.createElement('span'), { className: 'name', textContent: u.name, title: `${u.name}, cadastro em ${formatTime(u.at)}` });
  if (u.serverName) name.appendChild(Object.assign(document.createElement('small'), { textContent: `convite: ${u.serverName}` }));
  const approve = Object.assign(document.createElement('button'), { type: 'button', className: 'approve', textContent: 'Liberar', title: 'Liberar a entrada no Squadz' });
  const reject = Object.assign(document.createElement('button'), { type: 'button', className: 'reject', textContent: '✕', title: 'Recusar' });
  reject.setAttribute('aria-label', `Recusar ${u.name}`);
  const send = (event) => {
    approve.disabled = reject.disabled = true;
    socket.emit(event, { userId: u.id }, (res) => {
      if (res?.ok) return;
      approve.disabled = reject.disabled = false;
      showActionError(res);
    });
  };
  approve.onclick = () => send('approve-user'); // a pessoa fica só no servidor do convite
  reject.onclick = async () => {
    const ok = await dialog({
      title: `Recusar ${u.name}`,
      text: servers.find((s) => s.main)?.id === u.serverId
        ? 'A conta fica barrada e não vê nada do Squadz. Dá para desfazer depois: botão direito no ícone do servidor → Banidos.'
        : `A pessoa não entra em ${u.serverName} e continua na sala de espera. Dá para desfazer depois: botão direito no ícone do servidor → Banidos.`,
      okLabel: 'Recusar',
      danger: true,
    });
    if (ok) send('reject-user');
  };
  li.append(name, approve, reject);
  return li;
}

socket.on('pending-users', (list) => {
  const someoneNew = list.some((u) => !waitingUsers.some((w) => w.id === u.id));
  setWaitingUsers(list);
  if (someoneNew) playSound('message');
});

// ---------- canais de texto ----------
function renderTextChannels() {
  const ul = $('text-channels');
  ul.innerHTML = '';
  for (const ch of here(channels.text)) {
    const li = document.createElement('li');
    li.className = 'channel' + (ch.id === currentText ? ' active' : '');
    li.dataset.channel = ch.id;
    li.innerHTML = '<span class="icon">#</span>';
    li.append(ch.name);
    const unread = unreadByChannel.get(ch.id);
    if (unread && ch.id !== currentText) {
      li.classList.add('unread');
      li.appendChild(unreadBadge(unread));
    }
    li.onclick = () => joinText(ch.id);
    li.oncontextmenu = (e) => channelMenu(e, ch, 'text');
    ul.appendChild(li);
  }
}

function joinText(id) {
  if (id == null) return;
  currentText = id;
  clearUnread(id);
  resetChatUi();
  lastTextByServer[currentServer] = id;
  document.querySelectorAll('#text-channels .channel').forEach((li) =>
    li.classList.toggle('active', Number(li.dataset.channel) === id));
  $('channel-title').textContent = channelName(id);
  $('msg-input').placeholder = `Conversar em #${channelName(id)}`;
  $('msg-form').classList.toggle('hidden', isGuideText(id));
  socket.emit('join-text', id);
}

socket.on('history', ({ channel, messages, more, guide }) => {
  if (guide) guideByChannel[channel] = guide;
  messagesByChannel[channel] = messages;
  hasMoreByChannel[channel] = !!more;
  if (channel === currentText) renderMessages();
});

// ---------- mensagens: resposta, edição, apagar, reações, digitando, busca ----------
const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥', '👏', '🎉'];
let replyingTo = null; // { id, author, text } da mensagem que o próximo envio vai responder
const typingUsers = new Map(); // userId -> { name, timer }

socket.on('message', ({ channel, msg }) => {
  (messagesByChannel[channel] ||= []).push(msg);
  if (channel === currentText) {
    appendMessage(msg, messagesByChannel[channel].at(-2), true);
    clearTyping(msg.userId); // mandou a mensagem: já não está mais digitando
  }
  if (isDmKey(channel)) {
    if (channel === currentText) markDmRead(dmOther(channel));
    refreshDms();
  }
  notifyMessage(channel, msg);
});

socket.on('message-edited', ({ channel, id, text, editedAt }) => {
  const list = messagesByChannel[channel] || [];
  const m = list.find((x) => x.id === id);
  if (!m) return;
  m.text = text;
  m.editedAt = editedAt;
  // as respostas a ela mostram o trecho novo
  const quoted = list.filter((x) => x.replyTo === id);
  for (const q of quoted) q.replyText = text.slice(0, 120);
  if (channel !== currentText) return;
  rerenderRow(m);
  quoted.forEach(rerenderRow);
});

socket.on('message-deleted', ({ channel, id }) => {
  const list = (messagesByChannel[channel] || []).filter((m) => m.id !== id);
  messagesByChannel[channel] = list;
  for (const m of list) if (m.replyTo === id) m.replyAuthor = m.replyText = null; // vira "Mensagem apagada"
  if (replyingTo?.id === id) cancelReply();
  if (channel === currentText) renderMessages(true);
});

socket.on('reactions', ({ channel, id, reactions }) => {
  const m = (messagesByChannel[channel] || []).find((x) => x.id === id);
  if (!m) return;
  m.reactions = reactions;
  if (channel === currentText) findRow(id)?.querySelector('.msg-reactions')?.replaceWith(reactionsBar(m));
});

function renderGuide(guide) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const section = (title, list) => {
    const wrap = el('section');
    wrap.append(el('h3', '', title), list);
    return wrap;
  };
  const card = el('article', 'guide');
  card.append(el('h2', '', guide.title), el('p', '', guide.intro));
  const steps = el('ol');
  guide.steps.forEach((text) => steps.append(el('li', '', text)));
  const commands = el('dl');
  guide.commands.forEach(([cmd, what]) => commands.append(el('dt', '', cmd), el('dd', '', what)));
  const tips = el('ul');
  guide.tips.forEach((text) => tips.append(el('li', '', text)));
  card.append(section('Para começar', steps), section('Comandos', commands), section('Bom saber', tips));
  card.append(el('p', 'guide-lock', '🔒 Este canal é só para leitura.'));
  $('messages').replaceChildren(card);
  $('messages').scrollTop = 0;
}

function renderMessages(keepScroll = false) {
  if (guideByChannel[currentText]) return renderGuide(guideByChannel[currentText]);
  const box = $('messages');
  const top = box.scrollTop;
  box.innerHTML = '';
  const list = messagesByChannel[currentText] || [];
  if (!list.length) {
    box.innerHTML = '<div class="empty"></div>';
    box.firstChild.textContent = isDmKey(currentText)
      ? `Este é o começo da sua conversa com ${shownName(dmWith, dmInfo(dmWith)?.name ?? '')}. Só vocês dois veem estas mensagens. 👋`
      : `Este é o começo do canal #${channelName(currentText)}. Diga oi! 👋`;
    return;
  }
  list.forEach((m, i) => appendMessage(m, list[i - 1], false));
  box.scrollTop = keepScroll ? top : box.scrollHeight;
}

const findRow = (id) => $('messages').querySelector(`.msg[data-id="${id}"]`);

function rerenderRow(msg) {
  const list = messagesByChannel[currentText] || [];
  const i = list.indexOf(msg);
  const row = findRow(msg.id);
  if (row && i >= 0) row.replaceWith(buildMessageRow(msg, list[i - 1]));
}

function appendMessage(msg, prev, scroll) {
  const box = $('messages');
  box.querySelector('.empty')?.remove();
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const follow = () => {
    if (scroll && (nearBottom || msg.userId === myUserId)) box.scrollTop = box.scrollHeight;
  };
  box.appendChild(buildMessageRow(msg, prev, follow));
  follow();
}

// monta a linha de uma mensagem; afterImage roda quando a imagem carrega (a altura muda)
function buildMessageRow(msg, prev, afterImage) {
  const cont = prev && (prev.userId ?? prev.author) === (msg.userId ?? msg.author) && msg.time - prev.time < 5 * 60 * 1000;

  const row = document.createElement('div');
  row.className = 'msg' + (cont ? ' cont' : '');
  row.dataset.id = msg.id;
  const authorPhoto = avatar(msg.author, msg.color, '', msg.avatar);
  if (msg.avatar) {
    authorPhoto.oncontextmenu = (e) => {
      e.stopPropagation(); // sem isso abriria também o menu da mensagem
      showMenu(e, photoMenuItem(msg.avatar));
    };
  }
  row.appendChild(authorPhoto);
  const body = document.createElement('div');
  body.className = 'msg-body';
  if (!cont) {
    const head = document.createElement('div');
    head.className = 'msg-head';
    const author = document.createElement('span');
    author.className = 'msg-author';
    author.style.color = msg.color;
    author.textContent = msg.userId ? shownName(msg.userId, msg.author) : msg.author;
    if (author.textContent !== msg.author) author.title = msg.author;
    const time = document.createElement('span');
    time.className = 'msg-time';
    time.textContent = formatTime(msg.time);
    head.append(author, time);
    body.appendChild(head);
  }
  if (msg.replyTo) body.appendChild(replyQuote(msg));
  if (msg.text) {
    const text = document.createElement('div');
    text.className = 'msg-text';
    text.appendChild(linkify(msg.text));
    if (highlightMentions(text)) row.classList.add('mentions-me');
    if (msg.editedAt) {
      const tag = document.createElement('span');
      tag.className = 'msg-edited';
      tag.textContent = '(editado)';
      tag.title = 'Editado em ' + formatTime(msg.editedAt);
      text.appendChild(tag);
    }
    body.appendChild(text);
    for (const v of youtubeIds(msg.text)) body.appendChild(youtubeEmbed(v.id, v.short));
  }
  if (msg.image) {
    const img = document.createElement('img');
    img.className = 'msg-image';
    img.src = msg.image;
    img.loading = 'lazy';
    img.onclick = () => openLightbox(msg.image);
    img.oncontextmenu = (e) => imageMenu(e, msg.image);
    img.onload = () => afterImage?.();
    body.appendChild(img);
  }
  body.appendChild(reactionsBar(msg));
  row.appendChild(body);
  row.appendChild(messageActions(msg, row));
  return row;
}

// citação da mensagem respondida; clicar leva até ela
function replyQuote(msg) {
  const quote = document.createElement('div');
  quote.className = 'msg-reply';
  if (!msg.replyAuthor) {
    quote.classList.add('gone');
    quote.textContent = '↩ Mensagem apagada';
    return quote;
  }
  const who = document.createElement('b');
  who.textContent = '↩ ' + msg.replyAuthor;
  const what = document.createElement('span');
  what.textContent = msg.replyText || (msg.replyImage ? '📷 Imagem' : '');
  quote.append(who, what);
  quote.onclick = () => jumpToMessage(msg.replyTo);
  return quote;
}

async function jumpToMessage(id) {
  // carrega páginas mais antigas até achar a mensagem (no máximo 40 páginas, 2000 mensagens)
  for (let i = 0; !findRow(id) && hasMoreByChannel[currentText] && i < 40; i++) if (!(await loadOlder())) break;
  const row = findRow(id);
  if (!row) return showComposerError('Não consegui achar essa mensagem no histórico');
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  row.classList.remove('flash');
  void row.offsetWidth; // reinicia a animação se clicar de novo
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1700);
}

// ---------- reações ----------
function reactionsBar(msg) {
  const bar = document.createElement('div');
  bar.className = 'msg-reactions';
  for (const r of msg.reactions || []) {
    const mine = r.userIds.includes(myUserId);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'reaction' + (mine ? ' mine' : '');
    chip.title = mine ? (r.userIds.length === 1 ? 'Você reagiu' : `Você e mais ${r.userIds.length - 1}`) : `${r.userIds.length} pessoa(s)`;
    const count = document.createElement('small');
    count.textContent = r.userIds.length;
    chip.append(document.createTextNode(r.emoji), count);
    chip.onclick = (e) => {
      e.stopPropagation();
      reactTo(msg.id, r.emoji);
    };
    bar.appendChild(chip);
  }
  return bar;
}

const reactTo = (id, emoji) => socket.emit('react', { id, emoji }, showActionError);

function closeReactPop() {
  document.querySelector('.react-pop')?.remove();
  document.querySelectorAll('.msg.actions-open').forEach((r) => r.classList.remove('actions-open'));
}

function openReactPop(btn, msg, row) {
  const same = document.querySelector('.react-pop')?.dataset.id === String(msg.id);
  closeReactPop();
  if (same) return; // clicar de novo no botão fecha
  const pop = document.createElement('div');
  pop.className = 'react-pop';
  pop.dataset.id = msg.id;
  for (const emoji of QUICK_REACTIONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = emoji;
    b.onclick = (e) => {
      e.stopPropagation();
      closeReactPop();
      reactTo(msg.id, emoji);
    };
    pop.appendChild(b);
  }
  document.body.appendChild(pop);
  const r = btn.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
  pop.style.top = (r.bottom + 6 + h > window.innerHeight ? r.top - h - 6 : r.bottom + 6) + 'px';
  row.classList.add('actions-open'); // a barra de ações não some enquanto o seletor está aberto
}

document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('.react-pop') && !e.target.closest('.msg-actions')) closeReactPop();
});
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeReactPop());
$('messages').addEventListener('scroll', closeReactPop);

// ---------- ações da mensagem: reagir, responder, editar, apagar ----------
const canDeleteMessage = (msg) =>
  msg.userId === myUserId || (!isDmKey(currentText) && ['admin', 'mod'].includes(serverRole()));

function messageActions(msg, row) {
  const bar = document.createElement('div');
  bar.className = 'msg-actions';
  const add = (label, title, fn, cls = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.title = title;
    if (cls) b.className = cls;
    b.onclick = (e) => {
      e.stopPropagation();
      fn(e.currentTarget);
    };
    bar.appendChild(b);
  };
  add('😀', 'Reagir', (btn) => openReactPop(btn, msg, row));
  add('↩', 'Responder', () => startReply(msg));
  if (msg.userId === myUserId && msg.text) add('✏️', 'Editar', () => startEdit(msg, row));
  if (canDeleteMessage(msg)) add('🗑️', 'Apagar', () => deleteMessage(msg), 'danger');
  return bar;
}

function startReply(msg) {
  replyingTo = { id: msg.id, author: msg.author, text: msg.text || '📷 Imagem' };
  const label = $('reply-text');
  const who = document.createElement('b');
  who.textContent = msg.userId ? shownName(msg.userId, msg.author) : msg.author;
  label.replaceChildren('Respondendo a ', who, ': ' + replyingTo.text.slice(0, 120));
  $('reply-bar').classList.remove('hidden');
  $('msg-input').focus();
}

function cancelReply() {
  replyingTo = null;
  $('reply-bar').classList.add('hidden');
}
$('reply-cancel').onclick = () => {
  cancelReply();
  $('msg-input').focus();
};

// edição na própria linha: Enter salva, Esc (ou clicar fora) cancela
function startEdit(msg, row) {
  const textEl = row.querySelector('.msg-text');
  if (!textEl || row.querySelector('.msg-edit')) return;
  const input = document.createElement('input');
  input.className = 'msg-edit';
  input.maxLength = 2000;
  input.value = msg.text;
  const hint = document.createElement('div');
  hint.className = 'msg-edit-hint';
  hint.textContent = 'Enter salva · Esc cancela';
  const wrap = document.createElement('div');
  wrap.append(input, hint);
  textEl.replaceWith(wrap);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  let done = false; // trocar o campo de lugar dispara o blur dele, que chamaria finish de novo
  const finish = (save) => {
    if (done || !wrap.isConnected) return;
    done = true;
    const text = input.value.trim();
    if (save && text && text !== msg.text) socket.emit('edit-message', { id: msg.id, text }, showActionError);
    wrap.replaceWith(textEl); // se salvou, o evento message-edited refaz a linha com o texto novo
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    }
  };
  input.onblur = () => finish(false);
}

async function deleteMessage(msg) {
  const ok = await dialog({ title: 'Apagar mensagem', text: 'Isso não pode ser desfeito.', okLabel: 'Apagar', danger: true });
  if (ok) socket.emit('delete-message', { id: msg.id }, showActionError);
}

// seta para cima com a caixa vazia edita a sua última mensagem; Esc cancela a resposta
$('msg-input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && replyingTo) return cancelReply();
  if (e.key !== 'ArrowUp' || e.currentTarget.value || replyingTo) return;
  const mine = [...(messagesByChannel[currentText] || [])].reverse().find((m) => m.userId === myUserId && m.text);
  const row = mine && findRow(mine.id);
  if (!row) return;
  e.preventDefault();
  row.scrollIntoView({ block: 'nearest' });
  startEdit(mine, row);
});

// ---------- "fulano está digitando…" ----------
let lastTypingSent = 0;
$('msg-input').addEventListener('input', () => {
  if (!$('msg-input').value.trim()) return;
  const now = Date.now();
  if (now - lastTypingSent < 2500) return;
  lastTypingSent = now;
  socket.emit('typing');
});

socket.on('typing', ({ channel, userId, name }) => {
  if (channel !== currentText || userId === myUserId) return;
  clearTimeout(typingUsers.get(userId)?.timer);
  typingUsers.set(userId, { name: shownName(userId, name), timer: setTimeout(() => clearTyping(userId), 4000) });
  renderTyping();
});

function clearTyping(userId) {
  const t = typingUsers.get(userId);
  if (!t) return;
  clearTimeout(t.timer);
  typingUsers.delete(userId);
  renderTyping();
}

function renderTyping() {
  const names = [...typingUsers.values()].map((t) => t.name);
  $('typing-bar').textContent = !names.length ? ''
    : names.length === 1 ? `${names[0]} está digitando…`
    : names.length === 2 ? `${names[0]} e ${names[1]} estão digitando…`
    : 'Várias pessoas estão digitando…';
}

// ---------- busca no canal aberto ----------
let searchSeq = 0;
let searchTimer = null;

function openSearch() {
  $('search-panel').classList.remove('hidden');
  $('search-input').focus();
}

function closeSearch() {
  clearTimeout(searchTimer);
  searchSeq++; // descarta resposta que ainda esteja a caminho
  $('search-panel').classList.add('hidden');
  $('search-input').value = '';
  $('search-results').replaceChildren();
}

$('btn-search').onclick = () => ($('search-panel').classList.contains('hidden') ? openSearch() : closeSearch());
$('search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 350); // o servidor aceita uma busca a cada 300 ms
});
// Esc fecha a busca com o foco no campo ou num resultado
$('search-panel').addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  closeSearch();
  $('msg-input').focus();
});

function runSearch() {
  const query = $('search-input').value.trim();
  const box = $('search-results');
  box.replaceChildren();
  if (query.length < 2) return;
  const seq = ++searchSeq;
  const channel = currentText;
  socket.emit('search', { query }, (res) => {
    if (seq !== searchSeq || channel !== currentText || !res?.ok) return;
    if (!res.results.length) {
      box.appendChild(Object.assign(document.createElement('div'), { className: 'search-empty', textContent: 'Nada encontrado.' }));
      return;
    }
    for (const hit of res.results) box.appendChild(searchHit(hit, query));
  });
}

function searchHit(hit, query) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'search-hit';
  const who = Object.assign(document.createElement('span'), { className: 'who', textContent: shownName(hit.userId, hit.author) });
  who.style.color = hit.color;
  const when = Object.assign(document.createElement('span'), { className: 'when', textContent: formatTime(hit.time) });
  const what = document.createElement('span');
  what.className = 'what';
  // destaca o trecho achado, sem usar innerHTML (o texto é de outras pessoas)
  const text = hit.text || '';
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) what.textContent = text;
  else {
    const mark = document.createElement('mark');
    mark.textContent = text.slice(at, at + query.length);
    what.append(text.slice(Math.max(0, at - 30), at), mark, text.slice(at + query.length, at + query.length + 80));
  }
  btn.append(who, when, what);
  btn.onclick = () => jumpToMessage(hit.id);
  return btn;
}

// ao trocar de canal ou de conversa: some o que era do canal anterior
function resetChatUi() {
  for (const t of typingUsers.values()) clearTimeout(t.timer);
  typingUsers.clear();
  renderTyping();
  cancelReply();
  closeSearch();
  closeReactPop();
}

// ---------- notificações de mensagem ----------
const BASE_TITLE = document.title;
let unreadAway = 0;
let lastChannelSound = 0;

function updateTitle() {
  document.title = unreadAway ? `(${unreadAway}) ${BASE_TITLE}` : BASE_TITLE;
}
function clearUnreadAway() {
  if (!unreadAway) return;
  unreadAway = 0;
  updateTitle();
}
window.addEventListener('focus', clearUnreadAway);
document.addEventListener('visibilitychange', () => !document.hidden && clearUnreadAway());

// o navegador só deixa pedir permissão depois de um clique; pede uma vez, já logado
let notifAsked = false;
function askNotificationPermission() {
  if (!myUserId || notifAsked || !settings.notifications) return;
  if (!('Notification' in window) || Notification.permission !== 'default') return;
  notifAsked = true;
  Notification.requestPermission().catch(() => {});
}
document.addEventListener('click', askNotificationPermission);

// só chega mensagem do canal aberto e das conversas privadas; então, para canal, "não estou vendo"
// quer dizer que o app está em segundo plano
function notifyMessage(channel, msg) {
  if (msg.userId === myUserId) return;
  const focused = document.hasFocus() && !document.hidden;
  if (channel === currentText && focused) return;
  const dm = isDmKey(channel);
  const now = Date.now();
  if (dm || now - lastChannelSound > 3000) { // canal movimentado não vira uma campainha sem fim
    if (!dm) lastChannelSound = now;
    playSound('message');
  }
  if (!focused) {
    unreadAway++;
    updateTitle();
  }
  if (!settings.notifications || !('Notification' in window) || Notification.permission !== 'granted') return;
  const who = shownName(msg.userId, msg.author);
  try {
    const n = new Notification(dm ? who : `${who} em #${channelName(channel)}`, {
      body: msg.text ? msg.text.slice(0, 140) : '📷 Imagem',
      tag: 'squadz-' + channel, // várias mensagens do mesmo canal viram um aviso só
      silent: true, // o som é o do próprio app (opção "Sons do app")
      icon: '/icon.png',
    });
    n.onclick = () => {
      window.focus();
      if (dm) openDm(msg.userId, { name: msg.author, color: msg.color, avatar: msg.avatar });
      else joinText(channel);
      n.close();
    };
    setTimeout(() => n.close(), 8000);
  } catch {}
}

// ---------- não lidas por canal ----------
// O servidor só entrega as mensagens do canal aberto; dos outros manda um aviso leve (channel-ping).
const unreadByChannel = new Map(); // id do canal -> { n, mention }

socket.on('channel-ping', ({ channel, mention, author, text }) => {
  if (channel === currentText && !inDms) return;
  const u = unreadByChannel.get(channel) || { n: 0, mention: false };
  u.n++;
  u.mention = u.mention || !!mention;
  unreadByChannel.set(channel, u);
  renderTextChannels();
  renderServers();
  if (mention) notifyMention(channel, author, text);
});

function clearUnread(id) {
  if (!unreadByChannel.delete(id)) return;
  renderTextChannels();
  renderServers();
}

function unreadBadge(u) {
  const badge = document.createElement('span');
  badge.className = 'unread-badge' + (u.mention ? ' mention' : '');
  badge.textContent = u.n > 99 ? '99+' : u.n;
  badge.title = u.mention ? 'Você foi citado' : 'Mensagens novas';
  return badge;
}

// citação em OUTRO canal: som sempre; aviso do sistema só com o app em segundo plano
function notifyMention(channel, author, text) {
  playSound('message');
  const focused = document.hasFocus() && !document.hidden;
  if (!focused) {
    unreadAway++;
    updateTitle();
  }
  if (focused || !settings.notifications || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(`${author} te citou em #${channelName(channel)}`, {
      body: (text || '').slice(0, 140), tag: 'squadz-mention-' + channel, silent: true, icon: '/icon.png',
    });
    n.onclick = () => {
      window.focus();
      const sv = serverOfChannel(channel);
      if (sv && (sv !== currentServer || inDms)) switchServer(sv);
      joinText(channel);
      n.close();
    };
    setTimeout(() => n.close(), 8000);
  } catch {}
}

// ---------- menções: destaque no texto e sugestão ao digitar @ ----------
const MENTION_RE = /(?<![\p{L}\p{N}_])@(?:"([^"\n]{3,24})"|([\p{L}\p{N}_.-]{3,24}))/gu;
const allMembers = () => {
  const seen = new Set();
  return [...onlineMembers, ...offlineMembers].filter((m) => !seen.has(m.id) && seen.add(m.id));
};

// destaca "@nome" de quem existe; devolve true se algum for eu. Só mexe em texto puro (nunca innerHTML).
function highlightMentions(el) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement.closest('a') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  const members = allMembers();
  let mentionsMe = false;
  for (const node of nodes) {
    const text = node.nodeValue;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of text.matchAll(MENTION_RE)) {
      const name = (m[1] ?? m[2]).replace(/[.-]+$/, '');
      const member = members.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!member) continue;
      const len = m[1] != null ? m[0].length : 1 + name.length; // sem a pontuação final
      const span = document.createElement('span');
      span.className = 'mention' + (member.id === myUserId ? ' me' : '');
      span.textContent = text.slice(m.index, m.index + len);
      frag.append(text.slice(last, m.index), span);
      last = m.index + len;
      if (member.id === myUserId) mentionsMe = true;
    }
    if (!last) continue;
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
  return mentionsMe;
}

const mentionPop = Object.assign(document.createElement('div'), { id: 'mention-pop', className: 'mention-pop hidden' });
$('msg-form').appendChild(mentionPop);
let mentionItems = [];
let mentionIndex = 0;
let mentionRange = null;

function closeMention() {
  mentionPop.classList.add('hidden');
  mentionItems = [];
}

function renderMention() {
  mentionPop.replaceChildren();
  mentionItems.forEach((m, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mention-item' + (i === mentionIndex ? ' active' : '');
    b.append(avatar(m.name, m.color, '', m.avatar), Object.assign(document.createElement('span'), { textContent: m.name }));
    b.onmousedown = (e) => {
      e.preventDefault(); // não tira o foco da caixa de texto
      pickMention(m);
    };
    mentionPop.appendChild(b);
  });
  mentionPop.classList.remove('hidden');
}

function updateMention() {
  const input = $('msg-input');
  const caret = input.selectionStart ?? input.value.length;
  const m = input.value.slice(0, caret).match(/(?:^|[\s(])@([\p{L}\p{N}_.-]{0,24})$/u);
  if (!m) return closeMention();
  const frag = m[1].toLowerCase();
  mentionItems = allMembers()
    .filter((x) => x.id !== myUserId && x.name.toLowerCase().includes(frag))
    .sort((a, b) => Number(b.name.toLowerCase().startsWith(frag)) - Number(a.name.toLowerCase().startsWith(frag)))
    .slice(0, 6);
  if (!mentionItems.length) return closeMention();
  mentionRange = { start: caret - m[1].length - 1, end: caret };
  mentionIndex = Math.min(mentionIndex, mentionItems.length - 1);
  renderMention();
}

function pickMention(member) {
  const input = $('msg-input');
  // nome com espaço ou símbolo vai entre aspas, que é o que o servidor entende
  const name = /^[\p{L}\p{N}_.-]+$/u.test(member.name) ? member.name : `"${member.name}"`;
  const v = input.value;
  input.value = v.slice(0, mentionRange.start) + '@' + name + ' ' + v.slice(mentionRange.end);
  const pos = mentionRange.start + 1 + name.length + 1;
  input.setSelectionRange(pos, pos);
  closeMention();
  input.focus();
}

$('msg-input').addEventListener('input', updateMention);
$('msg-input').addEventListener('click', updateMention);
$('msg-input').addEventListener('blur', () => setTimeout(closeMention, 120));
$('msg-input').addEventListener('keydown', (e) => {
  if (mentionPop.classList.contains('hidden') || !mentionItems.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    mentionIndex = (mentionIndex + (e.key === 'ArrowDown' ? 1 : -1) + mentionItems.length) % mentionItems.length;
    renderMention();
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    pickMention(mentionItems[mentionIndex]);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeMention();
  }
});

// ---------- mensagens antigas: carrega mais ao rolar pra cima ----------
const hasMoreByChannel = {};
let olderPromise = null;

function loadOlder() {
  if (olderPromise) return olderPromise; // já está carregando: quem pediu espera o mesmo resultado
  const channel = currentText;
  const first = messagesByChannel[channel]?.[0];
  if (!first || !hasMoreByChannel[channel]) return Promise.resolve(false);
  olderPromise = new Promise((resolve) => {
    socket.emit('history-before', { before: first.id }, (res) => {
      olderPromise = null;
      if (!res?.ok || channel !== currentText) return resolve(false);
      hasMoreByChannel[channel] = res.more;
      const have = new Set((messagesByChannel[channel] || []).map((m) => m.id));
      const fresh = res.messages.filter((m) => !have.has(m.id));
      if (!fresh.length) return resolve(false);
      const box = $('messages');
      const before = box.scrollHeight;
      messagesByChannel[channel] = [...fresh, ...messagesByChannel[channel]];
      renderMessages(true);
      box.scrollTop += box.scrollHeight - before; // fica no mesmo ponto que a pessoa estava lendo
      resolve(true);
    });
  });
  return olderPromise;
}

$('messages').addEventListener('scroll', () => {
  if ($('messages').scrollTop < 80) loadOlder();
});

// ---------- registro de moderação (admin) ----------
function showModLog(s) {
  socket.emit('mod-log', { serverId: s.id }, (res) => {
    if (!res?.ok) return showActionError(res);
    $('modlog-title').textContent = `Registro de moderação — ${s.name}`;
    const list = $('modlog-list');
    list.replaceChildren();
    if (!res.entries.length) list.appendChild(Object.assign(document.createElement('div'), { className: 'modlog-empty', textContent: 'Nada registrado ainda.' }));
    for (const e of res.entries) list.appendChild(modLogRow(e));
    $('modlog').classList.remove('hidden');
  });
}

function modLogRow(e) {
  const who = e.actor || 'alguém';
  const target = e.target || 'alguém';
  const text = {
    ban: `${who} baniu ${target}`,
    unban: `${who} desbaniu ${target}`,
    approve: `${who} liberou ${target} da sala de espera`,
    reject: `${who} recusou ${target} na sala de espera`,
    role: `${who} mudou o cargo de ${target} para ${ROLE_LABELS[e.detail] || e.detail}`,
    delete: `${who} apagou uma mensagem de ${target}${e.detail ? `: “${e.detail}”` : ''}`,
  }[e.action] || `${who}: ${e.action} ${target}`;
  const row = document.createElement('div');
  row.className = 'modlog-row';
  row.append(
    Object.assign(document.createElement('span'), { className: 'when', textContent: formatTime(e.at) }),
    Object.assign(document.createElement('span'), { className: 'what', textContent: text }),
  );
  return row;
}

const closeModLog = () => $('modlog').classList.add('hidden');
$('modlog-close').onclick = closeModLog;
$('modlog').addEventListener('mousedown', (e) => e.target === $('modlog') && closeModLog());
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeModLog());

// ---------- banimento ----------
async function banUser(u) {
  const main = servers.find((s) => s.id === currentServer)?.main;
  const ok = await dialog({
    title: `Banir ${u.name}`,
    text: main
      ? 'A conta dele é derrubada agora e não consegue mais entrar no Squadz. Dá para desbanir depois: botão direito no ícone do servidor → Banidos.'
      : 'Ele sai deste servidor e não consegue voltar pelo convite. Dá para desbanir depois: botão direito no ícone do servidor → Banidos.',
    okLabel: 'Banir',
    danger: true,
  });
  if (ok) socket.emit('ban-user', { userId: u.id, serverId: currentServer }, showActionError);
}

function showBans(e, s) {
  socket.emit('bans-list', { serverId: s.id }, (res) => {
    if (!res?.ok) return showActionError(res);
    if (!res.bans.length) return alertBox('Ninguém está banido deste servidor.');
    showMenu(e, [
      { label: 'Clique para desbanir', header: true },
      ...res.bans.map((b) => ({ label: b.name, action: () => socket.emit('unban-user', { userId: b.id, serverId: s.id }, showActionError) })),
    ]);
  });
}

// banido do servidor principal: o servidor já apagou a sessão e vai cortar a conexão
socket.on('banned', async ({ serverId, refused }) => {
  if (!(servers.find((s) => s.id === serverId)?.main ?? serverId === 1)) return;
  setToken(null);
  await alertBox(refused ? 'Sua entrada no Squadz não foi aprovada.' : 'Você foi banido do Squadz.');
  location.reload();
});

// ---------- envio de mensagens e imagens ----------
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
let pendingImage = null; // File

function showComposerError(text) {
  $('composer-error').textContent = text;
  if (text) setTimeout(() => $('composer-error').textContent === text && ($('composer-error').textContent = ''), 4000);
}

function setAttachment(file) {
  if (pendingImage) URL.revokeObjectURL($('attachment-img').src);
  pendingImage = null;
  $('attachment').classList.add('hidden');
  if (!file) return;
  if (!IMAGE_TYPES.includes(file.type)) return showComposerError('Só dá para enviar PNG, JPG, GIF ou WEBP');
  if (file.size > MAX_IMAGE_BYTES) return showComposerError('A imagem precisa ter no máximo 5 MB');
  pendingImage = file;
  $('attachment-img').src = URL.createObjectURL(file);
  $('attachment').classList.remove('hidden');
  $('msg-input').focus();
}

$('btn-attach').onclick = () => $('file-input').click();
$('file-input').onchange = (e) => {
  setAttachment(e.target.files[0]);
  e.target.value = '';
};
$('attachment-remove').onclick = () => setAttachment(null);

$('msg-input').addEventListener('paste', (e) => {
  const file = [...e.clipboardData.files].find((f) => f.type.startsWith('image/'));
  if (file) {
    e.preventDefault();
    setAttachment(file);
  }
});

let dragDepth = 0;
const mainEl = document.querySelector('.main');
mainEl.addEventListener('dragenter', (e) => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  $('drop-hint').classList.remove('hidden');
});
mainEl.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    $('drop-hint').classList.add('hidden');
  }
});
mainEl.addEventListener('dragover', (e) => e.preventDefault());
mainEl.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-hint').classList.add('hidden');
  const file = [...e.dataTransfer.files].find((f) => f.type.startsWith('image/'));
  if (file) setAttachment(file);
});

$('msg-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('msg-input');
  const text = input.value.trim();
  if (!text && !pendingImage) return;
  if (!pendingImage && runMusicCommand(text)) {
    input.value = '';
    return;
  }

  const payload = { text };
  if (replyingTo) payload.replyTo = replyingTo.id;
  if (pendingImage) payload.image = { type: pendingImage.type, data: await pendingImage.arrayBuffer() };

  input.value = '';
  setAttachment(null);
  cancelReply();
  socket.emit('message', payload, (res) => {
    if (!res?.ok && res?.error) {
      showComposerError(res.error);
      if (!input.value) input.value = text; // barrado (ex.: rápido demais): não perde o que a pessoa escreveu
    }
  });
});

// ---------- membros online ----------
const ROLE_LABELS = { admin: 'Admin', mod: 'Moderador', membro: 'Membro' };
const ROLE_ORDER = ['admin', 'mod', 'membro'];

socket.on('online', (list) => {
  const mine = list.find((u) => u.id === myUserId);
  if (mine && mine.role !== myRole) setRole(mine.role);

  onlineMembers = list;
  renderMemberLists();
});

socket.on('offline', (list) => {
  offlineMembers = list;
  renderMemberLists();
});

let onlineMembers = [], offlineMembers = [];

// nos outros servidores só aparecem os membros de lá, com o cargo de lá
function renderMemberLists() {
  const s = servers.find((x) => x.id === currentServer);
  const pick = (list) => (s?.members ? list.filter((u) => s.members[u.id]).map((u) => ({ ...u, role: s.members[u.id] })) : list.filter((u) => u.main));
  const online = pick(onlineMembers), offline = pick(offlineMembers);
  $('online-count').textContent = online.length;
  renderMembers($('online-list'), online);
  $('offline-count').textContent = offline.length;
  $('offline-category').classList.toggle('hidden', !offline.length);
  renderMembers($('offline-list'), offline);
}

// ---------- apelidos (só para mim) ----------
const NICK_KEY = 'azilado-apelidos';
let nicknames = {};
try { nicknames = JSON.parse(localStorage.getItem(NICK_KEY)) || {}; } catch {}

const shownName = (userId, name) => nicknames[userId] || name;

async function editNickname(userId, name) {
  const value = await dialog({
    title: `Apelido para ${name}`,
    text: 'Só você vê esse apelido. Deixe vazio para voltar ao nome original.',
    value: nicknames[userId] ?? '',
  });
  if (value === null) return;
  if (value) nicknames[userId] = value.slice(0, 32);
  else delete nicknames[userId];
  try { localStorage.setItem(NICK_KEY, JSON.stringify(nicknames)); } catch {}
  // redesenha tudo que mostra nomes
  renderMemberLists();
  renderVoiceChannels();
  renderDmList();
  if (inDms) showDms();
  if (currentText) renderMessages();
  if (currentVoice) {
    pruneRemoteTiles();
    renderScreenInvites();
  }
}

function renderMembers(ul, list) {
  ul.innerHTML = '';
  list.sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.name.localeCompare(b.name));
  for (const u of list) {
    const li = document.createElement('li');
    li.appendChild(avatar(u.name, u.color, '', u.avatar));
    const name = document.createElement('span');
    name.className = 'member-name';
    name.textContent = shownName(u.id, u.name) + (u.id === myUserId ? ' (você)' : '');
    if (nicknames[u.id]) name.title = u.name;
    li.appendChild(name);
    if (u.role !== 'membro') {
      const badge = document.createElement('span');
      badge.className = 'role-badge role-' + u.role;
      badge.textContent = ROLE_LABELS[u.role];
      li.appendChild(badge);
    }
    li.oncontextmenu = (e) => memberMenu(e, u);
    ul.appendChild(li);
  }
}

function memberMenu(e, u) {
  if (u.id === myUserId) return;
  const items = [
    ...photoMenuItem(u.avatar),
    { label: 'Enviar mensagem', action: () => openDm(u.id, { name: u.name, color: u.color, avatar: u.avatar }) },
    { label: 'Mudar apelido', action: () => editNickname(u.id, u.name) },
  ];
  if (serverRole() === 'admin') {
    items.push(
      { label: 'Cargo', header: true },
      ...ROLE_ORDER.map((role) => ({
        label: ROLE_LABELS[role],
        checked: u.role === role,
        action: () => socket.emit('set-role', { userId: u.id, role, serverId: currentServer }, showActionError),
      })),
    );
  }
  const mainRole = servers.find((s) => s.main)?.role;
  if (!u.main && ['admin', 'mod'].includes(mainRole)) {
    const mainName = servers.find((s) => s.main).name;
    items.push({ separator: true }, { label: `Adicionar ao ${mainName}`, action: () => socket.emit('add-to-main', { userId: u.id }, showActionError) });
  }
  if (mainRole === 'admin') {
    items.push({ separator: true }, { label: 'Redefinir senha', danger: true, action: () => resetPassword(u) });
  }
  if (serverRole() === 'admin' && u.role !== 'admin') {
    if (!items.at(-1)?.danger) items.push({ separator: true });
    items.push({ label: 'Banir…', danger: true, action: () => banUser(u) });
  }
  showMenu(e, items);
}

async function resetPassword(u) {
  const ok = await dialog({
    title: `Redefinir senha de ${u.name}`,
    text: 'Uma senha temporária será gerada e a senha atual deixa de funcionar.',
    okLabel: 'Redefinir',
    danger: true,
  });
  if (!ok) return;
  socket.emit('reset-password', { userId: u.id }, (res) => {
    if (!res?.ok) return showActionError(res);
    dialog({
      title: `Nova senha de ${u.name}`,
      text: 'Esta é a nova senha, já está valendo. Copie e passe para a pessoa (ela pode trocá-la em Editar perfil).',
      value: res.password,
      readOnly: true,
      okLabel: 'OK',
    });
  });
}

// ---------- editar perfil ----------
let profileImage; // File para trocar, null para remover, undefined para manter
let profilePreviewUrl = null;

function setProfilePreview(image) {
  if (profilePreviewUrl) URL.revokeObjectURL(profilePreviewUrl);
  profilePreviewUrl = image instanceof File ? URL.createObjectURL(image) : null;
  const name = $('profile-name').value.trim() || myProfile.name;
  const url = image === undefined ? myProfile.avatar : profilePreviewUrl;
  paintAvatar($('profile-preview'), name, myProfile.color, url);
  $('profile-remove').classList.toggle('hidden', !url);
}

function openProfile() {
  profileImage = undefined;
  $('profile-name').value = myProfile.name;
  $('profile-email').value = myProfile.email || '';
  $('profile-current').value = '';
  $('profile-password').value = '';
  $('profile-error').textContent = '';
  setProfilePreview(undefined);
  $('profile').classList.remove('hidden');
  $('profile-name').focus();
}

function closeProfile() {
  $('profile').classList.add('hidden');
  if (myProfile) setProfilePreview(profileImage = undefined);
}

$('btn-profile').onclick = openProfile;
$('profile-cancel').onclick = closeProfile;
$('profile').addEventListener('mousedown', (e) => e.target === $('profile') && closeProfile());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('profile').classList.contains('hidden')) closeProfile();
});
$('profile-pick').onclick = () => $('profile-file').click();
$('profile-remove').onclick = () => setProfilePreview(profileImage = null);
$('profile-name').oninput = () => setProfilePreview(profileImage);
$('profile-file').onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (!IMAGE_TYPES.includes(file.type)) return ($('profile-error').textContent = 'Use PNG, JPG, GIF ou WEBP');
  if (file.size > MAX_IMAGE_BYTES) return ($('profile-error').textContent = 'A imagem precisa ter no máximo 5 MB');
  $('profile-error').textContent = '';
  setProfilePreview(profileImage = file);
};

$('profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = { name: $('profile-name').value.trim() };
  if (profileImage === null) payload.avatar = null;
  else if (profileImage) payload.avatar = { type: profileImage.type, data: await profileImage.arrayBuffer() };
  $('profile-save').disabled = true;
  const current = $('profile-current').value;
  const password = $('profile-password').value;
  // o perfil vai primeiro: a troca de email confere a senha atual antes de ela mudar
  payload.email = $('profile-email').value.trim();
  payload.current = current;
  const res = await new Promise((resolve) => socket.emit('update-profile', payload, resolve));
  if (!res?.ok) {
    $('profile-save').disabled = false;
    return ($('profile-error').textContent = res?.error || 'Não foi possível salvar');
  }
  showMe(res.user);
  if (password) {
    const res = await new Promise((resolve) => socket.emit('change-password', { current, password }, resolve));
    if (!res?.ok) {
      $('profile-save').disabled = false;
      return ($('profile-error').textContent = res?.error || 'Não foi possível trocar a senha');
    }
  }
  $('profile-save').disabled = false;
  closeProfile();
});

// atualiza nome e foto nas mensagens já carregadas
socket.on('profile-updated', (user) => {
  if (user.id === myUserId) showMe({ ...myProfile, ...user });
  for (const list of Object.values(messagesByChannel)) {
    for (const m of list) {
      if (m.userId === user.id) Object.assign(m, { author: user.name, avatar: user.avatar });
    }
  }
  if (currentText) renderMessages();
});

// ---------- canais de voz ----------
function renderVoiceChannels() {
  const ul = $('voice-channels');
  ul.innerHTML = '';
  for (const ch of here(channels.voice)) {
    const li = document.createElement('li');
    const row = document.createElement('div');
    row.className = 'channel' + (ch.id === currentVoice ? ' active' : '');
    row.innerHTML = `<span class="icon">${ch.afk ? '💤' : '🔊'}</span>`;
    row.append(ch.name);
    row.onclick = () => joinVoice(ch.id);
    row.oncontextmenu = (e) => channelMenu(e, ch, 'voice');
    li.appendChild(row);

    const users = document.createElement('div');
    users.className = 'voice-users';
    for (const u of voiceState[ch.id] || []) {
      const vu = document.createElement('div');
      vu.className = 'voice-user';
      const av = avatar(u.name, u.color, speakingIds.has(u.id) ? 'speaking' : '', u.avatar);
      av.dataset.user = u.id;
      vu.appendChild(av);
      const name = document.createElement('span');
      name.className = 'voice-user-name';
      name.textContent = shownName(u.userId, u.name);
      if (nicknames[u.userId]) name.title = u.name;
      vu.appendChild(name);
      if (u.deafened || u.muted) {
        const icon = document.createElement('span');
        icon.className = 'voice-user-icon';
        icon.innerHTML = u.deafened ? ICONS.headsetOff(15) : ICONS.micOff(15);
        icon.title = u.deafened ? 'Som desativado' : 'Microfone silenciado';
        vu.appendChild(icon);
      }
      if (u.cameraId) {
        const cam = document.createElement('span');
        cam.className = 'voice-user-icon';
        cam.textContent = '📷';
        cam.title = 'Câmera ligada';
        vu.appendChild(cam);
      }
      if (u.sharing) {
        const live = document.createElement('span');
        live.className = 'badge-live';
        live.textContent = 'AO VIVO';
        if (ch.id === currentVoice && u.id !== myId) {
          live.classList.add('clickable');
          live.title = 'Assistir transmissão';
          live.onclick = () => watchScreen(u.id);
        }
        vu.appendChild(live);
      }
      vu.oncontextmenu = (e) => voiceUserMenu(e, u, ch.id);
      users.appendChild(vu);
    }
    li.appendChild(users);
    ul.appendChild(li);
  }
}

socket.on('voice-state', (state) => {
  voiceState = state;
  voiceSounds(state);
  const inVoice = new Set(Object.values(state).flat().map((u) => u.id));
  for (const id of speakingIds) if (!inVoice.has(id)) speakingIds.delete(id);
  renderVoiceChannels();
  // aplica o volume escolhido para cada pessoa (o áudio chega antes de sabermos de quem é)
  document.querySelectorAll('#audio-sink audio').forEach(applyPeerVolume);
  // remove vídeos que a pessoa parou de enviar e atualiza as legendas (tela ou câmera)
  if (currentVoice) {
    pruneRemoteTiles();
    renderScreenInvites();
    // confere de novo depois, para vídeos que eram novos demais para remover agora
    setTimeout(pruneRemoteTiles, 3500);
  }
});

function pruneRemoteTiles() {
  document.querySelectorAll('#audio-sink audio').forEach((a) => {
    const u = voiceUser(a.dataset.peer);
    if (u?.screenId === a.dataset.stream && watching.get(a.dataset.peer) !== a.dataset.stream) removeAudio(a);
  });
  document.querySelectorAll('#stage .tile:not(.invite)').forEach((t) => {
    if (t.dataset.peer === myId) return;
    const u = voiceUser(t.dataset.peer);
    // tela que eu não pedi para assistir (quem transmite ainda está com a versão antiga) também sai
    const unwanted = u?.screenId === t.dataset.stream && watching.get(t.dataset.peer) !== t.dataset.stream;
    if (unwanted) return t.remove();
    const active = u && [u.screenId, u.cameraId].includes(t.dataset.stream);
    // o vídeo pode chegar antes do aviso de quem começou a enviar; dá um tempo antes de remover
    if (!active && Date.now() - Number(t.dataset.born) > 3000) t.remove();
    else {
      t.querySelector('.label').textContent = tileLabel(t.dataset.peer, t.dataset.stream);
      ensureStreamControls(t);
    }
  });
  updateStage();
}

function voiceUser(peerId) {
  for (const list of Object.values(voiceState)) {
    const u = list.find((x) => x.id === peerId);
    if (u) return u;
  }
  return null;
}

function nameOf(peerId) {
  const u = voiceUser(peerId);
  return u ? shownName(u.userId, u.name) : 'Usuário';
}

async function joinVoice(id) {
  if (id === currentVoice) return;
  if (currentVoice) leaveVoice({ quiet: true }); // trocando de sala: só toca o som de entrar
  await setupMic();

  currentVoice = id;
  applyMic();
  $('voice-panel').classList.remove('hidden');
  $('voice-name').textContent = `${channelName(id)} / ${serverName(serverOfChannel(id))}`;
  socket.emit('join-voice', id, (existingPeers) => {
    existingPeers.forEach((peerId) => createPeer(peerId));
  });
  playSound('join');
  sendMediaState();
  renderVoiceChannels();
  startSpeakingDetection();
  startGameDetection();
  startVoiceHealth();
  syncGlobalPtt();
}

// também é o onclick do botão de sair, então o argumento pode ser o evento do clique
function leaveVoice({ quiet = false, offline = false } = {}) {
  if (currentVoice && !quiet) playSound('disconnect');
  stopSpeakingDetection();
  stopGameDetection();
  stopVoiceHealth();
  setPtt(false);
  stopShare(false);
  stopCamera(false);
  for (const id of [...peers.keys()]) closePeer(id);
  if (!offline) socket.emit('leave-voice');
  currentVoice = null;
  syncGlobalPtt();
  clearMusic();
  watching.clear();
  $('voice-panel').classList.add('hidden');
  $('stage').innerHTML = '';
  updateStage();
  renderVoiceChannels();
}

$('btn-leave').onclick = () => { rejoinVoice = null; leaveVoice(); };

// a mesma conta entrou numa sala de voz por outro lugar (app, navegador, celular): esta sai.
// O servidor já tirou esta conexão da sala; não volta sozinha para não ficar uma tirando a outra
socket.on('voice-elsewhere', () => {
  rejoinVoice = null;
  if (!currentVoice) return;
  leaveVoice({ offline: true });
  setTimeout(() => alert('Você entrou numa sala de voz por outro aparelho ou janela, então saiu daqui.'), 50);
});

// o servidor move para a sala AFK quem fica muito tempo sem falar, e mods podem mover/desconectar
socket.on('move-voice', (id) => {
  if (!currentVoice) return;
  if (id === null) leaveVoice();
  else if (id !== currentVoice) joinVoice(id);
});

function setMuted(value) {
  muted = value;
  applyMic();
  $('btn-mute').classList.toggle('muted', muted);
  $('btn-mute').innerHTML = muted ? ICONS.micOff() : ICONS.mic();
  $('btn-mute').title = muted ? 'Ativar microfone' : 'Silenciar microfone';
  if (muted) setSpeaking(false);
}

// ensurdecer: silencia o microfone e o som de todo mundo; ao voltar, o microfone volta como estava
let deafened = false;
let mutedBeforeDeafen = false;

function setDeafened(value) {
  deafened = value;
  if (deafened) mutedBeforeDeafen = muted;
  setMuted(deafened || mutedBeforeDeafen);
  document.querySelectorAll('#audio-sink audio').forEach(applyPeerVolume);
  applyMusicVolume();
  $('btn-deafen').classList.toggle('muted', deafened);
  $('btn-deafen').innerHTML = deafened ? ICONS.headsetOff() : ICONS.headset();
  $('btn-deafen').title = deafened ? 'Ativar som' : 'Desativar som e microfone';
}

$('btn-mute').innerHTML = ICONS.mic();
$('btn-deafen').innerHTML = ICONS.headset();

$('btn-mute').onclick = () => {
  // como no Discord: ativar o microfone enquanto ensurdecido também volta o som
  if (deafened) {
    mutedBeforeDeafen = false;
    setDeafened(false);
    playSound('undeafen');
  } else {
    setMuted(!muted);
    playSound(muted ? 'mute' : 'unmute');
  }
  sendMediaState();
};

$('btn-deafen').onclick = () => {
  setDeafened(!deafened);
  playSound(deafened ? 'deafen' : 'undeafen');
  sendMediaState();
};

// ---------- microfone e anti-ruído ----------
// O microfone passa por: supressão de ruído com IA (RNNoise, como o Krisp do Discord) → volume do microfone → filtros que cortam o que não é voz (zumbido grave e
// chiado agudo) → "portão" que só deixa passar enquanto você fala (ou aperta a tecla do Apertar
// para Falar). Assim o som das caixas e o barulho de fundo não vazam nos silêncios.
const SETTINGS_KEY = 'azilado-voz';
const DEFAULT_SETTINGS = {
  micId: '',
  speakerId: '',
  micVolume: 100,     // %, até 200
  speakerVolume: 100, // %
  aiNoise: true, // supressão de ruído com IA (desligada no perfil Estúdio)
  profile: 'isolamento', // 'isolamento' | 'estudio' | 'personalizado'
  echo: true,  // usados no perfil personalizado
  noise: true,
  agc: true,
  sensitivity: -50, // dB; abaixo disso o portão fica fechado
  ptt: false,
  sounds: true, // sons de entrar/sair da sala, câmera, transmissão e mensagem privada
  notifications: true, // aviso do sistema para mensagem privada e para o canal aberto com o app em segundo plano
  watchQuality: '1080p30', // como eu quero receber as telas dos outros (chave de STREAM_QUALITY)
  pttKey: null,   // KeyboardEvent.code ou 'Mouse3'/'Mouse4'
  pttLabel: '',
};
const settings = { ...DEFAULT_SETTINGS };
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY))); } catch {}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {}
}

const SPEAK_HOLD_MS = 400; // segura o portão aberto entre sílabas
const STUDIO_SPEAK_DB = -60; // no perfil Estúdio o portão fica aberto; isso só acende o indicador
const speakingIds = new Set();
let audioCtx = null;
let micSource = null;
let rnnoiseNode = null;
let rnnoiseLoading = null;
let inputGain = null, highpass = null, lowpass = null, gateGain = null, voiceLevel = null;
let speakTimer = null;
let isSpeaking = false;     // indicador verde e atividade para o AFK
let isTransmitting = false; // portão aberto
let lastLevelDb = -100;
let pttHeld = false;
let settingsOpen = false;
let testing = false;

// monta o caminho do áudio uma vez; trocar de microfone só troca a entrada, então as conexões
// de voz continuam usando o mesmo sendStream e ninguém cai
function buildAudioGraph() {
  if (inputGain) return;
  // o RNNoise só funciona em 48 kHz
  audioCtx ||= new AudioContext({ sampleRate: 48000 });
  // depois de muito tempo (PC suspenso, fone trocado, Windows desligando o aparelho de som) o
  // AudioContext pode parar sozinho; aí o sendStream só manda silêncio e quem entra não ouve nada
  audioCtx.onstatechange = () => {
    if (audioCtx.state !== 'running' && audioCtx.state !== 'closed') audioCtx.resume().catch(() => {});
  };
  inputGain = new GainNode(audioCtx, { gain: settings.micVolume / 100 });
  highpass = new BiquadFilterNode(audioCtx, { type: 'highpass' });
  lowpass = new BiquadFilterNode(audioCtx, { type: 'lowpass' });
  gateGain = new GainNode(audioCtx, { gain: 0 });
  const dest = audioCtx.createMediaStreamDestination();
  inputGain.connect(highpass).connect(lowpass).connect(gateGain).connect(dest);
  sendStream = dest.stream;

  // caminho de medição: só a faixa da fala, para teclado e barulhos não abrirem o portão
  const voiceLow = new BiquadFilterNode(audioCtx, { type: 'highpass', frequency: 250 });
  const voiceHigh = new BiquadFilterNode(audioCtx, { type: 'lowpass', frequency: 3500 });
  voiceLevel = new AnalyserNode(audioCtx, { fftSize: 1024 });
  inputGain.connect(voiceLow).connect(voiceHigh).connect(voiceLevel);
  applyFilters();
}

function applyFilters() {
  const studio = settings.profile === 'estudio';
  highpass.frequency.value = studio ? 10 : 90;
  lowpass.frequency.value = studio ? 20000 : 9000;
}

function micConstraints() {
  const p = settings.profile;
  const on = (key) => p === 'isolamento' || (p === 'personalizado' && settings[key]);
  return {
    deviceId: settings.micId ? { exact: settings.micId } : undefined,
    channelCount: 1,
    // 'all' cancela todo o som do PC, não só as vozes da chamada: sem ele, a música do player do YouTube
    // (e o som do jogo) vaza para o microfone. Navegador antigo entende o texto como true.
    echoCancellation: on('echo') ? 'all' : false,
    noiseSuppression: on('noise'),
    autoGainControl: on('agc'),
    voiceIsolation: p === 'isolamento', // só em navegadores mais novos; os outros ignoram
  };
}

// (re)abre o microfone com o aparelho e o perfil escolhidos
async function openMic() {
  buildAudioGraph();
  audioCtx.resume();
  // solta o microfone anterior antes: alguns microfones USB no Windows (ex.: HyperX QuadCast)
  // não abrem duas vezes ao mesmo tempo e entregam só silêncio
  micSource?.disconnect();
  micSource = null;
  micStream?.getTracks().forEach((t) => t.stop());
  micStream = null;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
  } catch (err) {
    if (settings.micId) {
      // o microfone escolhido sumiu (desconectado): volta para o padrão do sistema
      settings.micId = '';
      saveSettings();
      return openMic();
    }
    console.warn('Sem microfone:', err);
    return false;
  }
  micStream = stream;
  // o Windows pode desligar o microfone USB depois de um tempo parado; a faixa termina e a voz
  // vira silêncio sem aviso. Reabre o microfone (o sendStream é o mesmo, ninguém precisa reconectar)
  stream.getAudioTracks().forEach((t) => {
    t.onended = () => {
      if (micStream === stream) openMic();
    };
  });
  micSource = audioCtx.createMediaStreamSource(stream);
  if (useAiNoise()) await ensureRnnoise();
  routeMic();
  return true;
}

const useAiNoise = () => settings.aiNoise && settings.profile !== 'estudio';

// carrega o RNNoise só quando for usar (são ~150 KB)
function ensureRnnoise() {
  rnnoiseLoading ||= (async () => {
    const lib = await import('/vendor/noise/index.js');
    const wasmBinary = await lib.loadRnnoise({
      url: '/vendor/noise/rnnoise.wasm',
      simdUrl: '/vendor/noise/rnnoise_simd.wasm',
    });
    await audioCtx.audioWorklet.addModule('/vendor/noise/rnnoise/workletProcessor.js');
    rnnoiseNode = new lib.RnnoiseWorkletNode(audioCtx, { wasmBinary, maxChannels: 1 });
    rnnoiseNode.connect(inputGain);
  })().catch((err) => {
    console.warn('Supressão de ruído com IA indisponível:', err);
    rnnoiseLoading = null;
  });
  return rnnoiseLoading;
}

// liga o microfone direto no volume ou passando antes pelo RNNoise
function routeMic() {
  if (!micSource) return;
  micSource.disconnect();
  micSource.connect(useAiNoise() && rnnoiseNode ? rnnoiseNode : inputGain);
}

async function setupMic() {
  if (!micStream) await openMic();
}

// volume atual da faixa de voz em dB (0 = máximo)
function readLevelDb() {
  const data = new Float32Array(voiceLevel.fftSize);
  voiceLevel.getFloatTimeDomainData(data);
  let sum = 0;
  for (const v of data) sum += v * v;
  return 20 * Math.log10(Math.sqrt(sum / data.length) || 1e-5);
}

function applyMic() {
  if (!gateGain) return;
  const open = !muted && currentVoice !== afkChannel && isTransmitting;
  // rampa curta para não estalar ao abrir/fechar
  gateGain.gain.setTargetAtTime(open ? 1 : 0, audioCtx.currentTime, open ? 0.005 : 0.05);
}

function startSpeakingDetection() {
  if (!voiceLevel || speakTimer) return;
  let lastLoud = 0;
  // setInterval em vez de requestAnimationFrame para continuar em abas em segundo plano;
  // intervalo curto para o portão abrir rápido e não comer o começo da fala
  speakTimer = setInterval(() => {
    lastLevelDb = readLevelDb();
    const now = performance.now();
    const studio = settings.profile === 'estudio';
    if (lastLevelDb > (studio ? STUDIO_SPEAK_DB : settings.sensitivity)) lastLoud = now;
    const voiced = now - lastLoud < SPEAK_HOLD_MS;
    setTransmitting(settings.ptt ? pttHeld : studio || voiced);
    setSpeaking(isTransmitting && voiced && !muted && currentVoice !== afkChannel);
  }, 20);
}

// o medidor das configurações também usa esse laço, então ele só para quando nada precisa dele
function stopSpeakingDetection() {
  if (!speakTimer || settingsOpen) return;
  clearInterval(speakTimer);
  speakTimer = null;
  setTransmitting(false);
  setSpeaking(false);
}

function setTransmitting(value) {
  if (value === isTransmitting) return;
  isTransmitting = value;
  applyMic();
}

function setSpeaking(value) {
  if (value === isSpeaking) return;
  isSpeaking = value;
  if (currentVoice) socket.emit('speaking', value);
  $('me-avatar').classList.toggle('speaking', value);
}

socket.on('speaking', ({ id, speaking }) => {
  if (speaking) speakingIds.add(id);
  else speakingIds.delete(id);
  document.querySelectorAll(`.avatar[data-user="${CSS.escape(id)}"]`).forEach((el) =>
    el.classList.toggle('speaking', speaking));
});

function sendMediaState() {
  socket.emit('media-state', { muted, deafened, screenId: screenStream?.id ?? null, cameraId: cameraStream?.id ?? null });
}

// ---------- apertar para falar ----------
let recordingPttKey = false;

function pttDown(code, label, e) {
  if (recordingPttKey) {
    e.preventDefault();
    recordingPttKey = false;
    settings.pttKey = code;
    settings.pttLabel = label;
    saveSettings();
    renderVoiceSettings();
    return;
  }
  if (settings.ptt && code === settings.pttKey) setPtt(true);
}

function pttUp(code) {
  if (code === settings.pttKey) setPtt(false);
}

// Abre o microfone NA HORA em que a tecla desce: antes esperava o laço de medição (até 20 ms) e a fala
// começava um pouco depois. Ao soltar, segura aberto um instante para não cortar o fim da última palavra.
const PTT_RELEASE_MS = 150;
let pttReleaseTimer = null;
function setPtt(down) {
  clearTimeout(pttReleaseTimer);
  if (down) {
    pttHeld = true;
    if (settings.ptt) setTransmitting(true);
    return;
  }
  pttReleaseTimer = setTimeout(() => {
    pttHeld = false;
    if (settings.ptt) setTransmitting(false);
  }, PTT_RELEASE_MS);
}

// App do Windows 1.7+: a tecla funciona com o jogo (ou qualquer outra janela) em primeiro plano. O ajudante
// só vigia a tecla escolhida e só conta "apertou/soltou" (veja desktop/ptt-hook.cs)
// var, não let: renderVoiceSettings (que chama syncGlobalPtt) pode rodar antes desta linha na inicialização
var globalPttOn = false;
window.aziladoDesktop?.ptt?.onChange((down) => setPtt(down));
function syncGlobalPtt() {
  const globalPtt = window.aziladoDesktop?.ptt;
  if (!globalPtt) return;
  const want = !!(settings.ptt && settings.pttKey && currentVoice && !recordingPttKey);
  if (want) globalPtt.watch(settings.pttKey);
  else if (globalPttOn) globalPtt.stop();
  globalPttOn = want;
}

document.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  if (recordingPttKey && e.key === 'Escape') {
    e.preventDefault(); // só cancela a escolha da tecla, sem fechar a janela
    recordingPttKey = false;
    return renderVoiceSettings();
  }
  pttDown(e.code, e.key.length === 1 ? e.key.toUpperCase() : e.key, e);
});
document.addEventListener('keyup', (e) => pttUp(e.code));
// botões laterais do mouse (os mais usados para apertar para falar)
document.addEventListener('mousedown', (e) => e.button > 2 && pttDown('Mouse' + e.button, `Mouse ${e.button + 1}`, e));
document.addEventListener('mouseup', (e) => e.button > 2 && pttUp('Mouse' + e.button));
// sem o ajudante do Windows, sair da janela "solta" a tecla (o soltar acontece onde o app não vê)
window.addEventListener('blur', () => { if (!globalPttOn) setPtt(false); });

// ---------- configurações de voz ----------
const METER_MIN_DB = -80;
let meterTimer = null;

function dbToPercent(db) {
  return Math.max(0, Math.min(100, ((db - METER_MIN_DB) / -METER_MIN_DB) * 100));
}

function fillSelect(select, devices, selected, fallbackLabel) {
  select.innerHTML = '';
  select.appendChild(new Option('Padrão do sistema', ''));
  devices
    .filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
    .forEach((d, i) => select.appendChild(new Option(d.label || `${fallbackLabel} ${i + 1}`, d.deviceId)));
  select.value = [...select.options].some((o) => o.value === selected) ? selected : '';
}

async function fillDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  fillSelect($('mic-select'), devices.filter((d) => d.kind === 'audioinput'), settings.micId, 'Microfone');
  fillSelect($('speaker-select'), devices.filter((d) => d.kind === 'audiooutput'), settings.speakerId, 'Alto-falante');
}
navigator.mediaDevices?.addEventListener('devicechange', () => settingsOpen && fillDevices());

function renderVoiceSettings() {
  syncGlobalPtt();
  $('mic-volume').value = settings.micVolume;
  $('mic-volume-value').textContent = settings.micVolume + '%';
  $('speaker-volume').value = settings.speakerVolume;
  $('speaker-volume-value').textContent = settings.speakerVolume + '%';
  document.querySelectorAll('input[name="profile"]').forEach((r) => (r.checked = r.value === settings.profile));
  $('custom-options').classList.toggle('hidden', settings.profile !== 'personalizado');
  $('opt-echo').checked = settings.echo;
  $('opt-noise').checked = settings.noise;
  $('opt-agc').checked = settings.agc;
  $('ai-noise').checked = settings.aiNoise;
  $('ai-noise').disabled = settings.profile === 'estudio';
  // no Estúdio e no Apertar para Falar o microfone não depende da sensibilidade
  $('sensitivity-box').classList.toggle('hidden', settings.profile === 'estudio' || settings.ptt);
  $('sensitivity').value = settings.sensitivity;
  $('sensitivity-value').textContent = `${settings.sensitivity} dB`;
  $('voice-meter-line').style.left = dbToPercent(settings.sensitivity) + '%';
  $('voice-meter-line').classList.toggle('hidden', settings.profile === 'estudio' || settings.ptt);
  $('ptt').checked = settings.ptt;
  $('opt-sounds').checked = settings.sounds;
  $('opt-notifs').checked = settings.notifications;
  $('stream-quality').value = watchQualityKey();
  $('ptt-box').classList.toggle('hidden', !settings.ptt);
  $('ptt-key').textContent = recordingPttKey ? 'Aperte uma tecla…' : settings.pttLabel || 'Escolher tecla';
  $('ptt-key').classList.toggle('recording', recordingPttKey);
  $('mic-test').textContent = testing ? 'Parar teste' : 'Teste do microfone';
  $('mic-test').classList.toggle('on', testing);
  $('speaker-field').classList.toggle('hidden', !('setSinkId' in HTMLMediaElement.prototype));
}

// a versão mais nova é maior? ('1.7.10' > '1.7.9')
function newerVersion(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

// rodapé das configurações: em que versão está o app do Windows e se há uma mais nova
async function showAppVersion() {
  const line = $('app-version-line');
  const desktop = window.aziladoDesktop;
  if (!desktop) {
    line.textContent = 'Squadz no navegador: sempre na versão mais nova';
    return;
  }
  // a versão só passou a ser informada no 1.7.1
  const info = desktop.version ? await desktop.version().catch(() => null) : null;
  line.textContent = info ? `Squadz para Windows ${info.version}` : 'Squadz para Windows (versão 1.7.0 ou anterior)';
  try {
    const { version: latest } = await (await fetch('/download/version')).json();
    if (!latest || (info && !newerVersion(latest, info.version))) return;
    line.append(` · Versão ${latest} disponível: `);
    if (info?.store) {
      line.append('atualize pela Microsoft Store');
      return;
    }
    const a = document.createElement('a');
    a.href = '/download';
    a.target = '_blank';
    a.textContent = 'baixar';
    line.append(a);
  } catch {}
}

async function openVoiceSettings() {
  settingsOpen = true;
  $('voice-settings').classList.remove('hidden');
  renderVoiceSettings();
  showAppVersion();
  await setupMic();
  if (!micStream) $('voice-meter-hint').textContent = 'Não foi possível acessar o microfone.';
  await fillDevices(); // os nomes dos aparelhos só aparecem depois da permissão do microfone
  if (!micStream) return;
  $('voice-meter-hint').textContent = '';
  startSpeakingDetection();
  meterTimer = setInterval(() => {
    $('voice-meter-fill').style.width = dbToPercent(lastLevelDb) + '%';
    $('voice-meter-fill').classList.toggle('open', isTransmitting && !muted);
  }, 50);
}

function closeVoiceSettings() {
  settingsOpen = false;
  recordingPttKey = false;
  syncGlobalPtt();
  setTesting(false);
  $('voice-settings').classList.add('hidden');
  clearInterval(meterTimer);
  meterTimer = null;
  if (!currentVoice) stopSpeakingDetection();
}

// teste: você ouve o próprio microfone exatamente como os outros vão ouvir
function setTesting(value) {
  if (!gateGain || value === testing) return;
  testing = value;
  if (testing) {
    audioCtx.setSinkId?.(settings.speakerId).catch(() => {});
    gateGain.connect(audioCtx.destination);
  } else gateGain.disconnect(audioCtx.destination);
  renderVoiceSettings();
}

$('mic-test').onclick = () => setTesting(!testing);

$('mic-select').onchange = async (e) => {
  settings.micId = e.target.value;
  saveSettings();
  await openMic();
};
$('speaker-select').onchange = (e) => {
  settings.speakerId = e.target.value;
  saveSettings();
  document.querySelectorAll('#audio-sink audio').forEach(applySpeaker);
  // o teste do microfone e os volumes acima de 100% saem pelo Web Audio
  audioCtx?.setSinkId?.(settings.speakerId).catch(() => {});
  sfxCtx?.setSinkId?.(settings.speakerId).catch(() => {});
};
$('mic-volume').oninput = (e) => {
  settings.micVolume = Number(e.target.value);
  saveSettings();
  inputGain?.gain.setTargetAtTime(settings.micVolume / 100, audioCtx.currentTime, 0.02);
  renderVoiceSettings();
};
$('speaker-volume').oninput = (e) => {
  settings.speakerVolume = Number(e.target.value);
  saveSettings();
  document.querySelectorAll('#audio-sink audio').forEach(applyPeerVolume);
  renderVoiceSettings();
};
document.querySelectorAll('input[name="profile"]').forEach((r) => {
  r.onchange = async () => {
    settings.profile = r.value;
    saveSettings();
    renderVoiceSettings();
    if (inputGain) applyFilters();
    if (micStream) await openMic(); // também liga/desliga o RNNoise conforme o perfil
  };
});
for (const [id, key] of [['opt-echo', 'echo'], ['opt-noise', 'noise'], ['opt-agc', 'agc']]) {
  $(id).onchange = async (e) => {
    settings[key] = e.target.checked;
    saveSettings();
    if (micStream) await openMic();
  };
}
$('ai-noise').onchange = async (e) => {
  settings.aiNoise = e.target.checked;
  saveSettings();
  if (micStream && useAiNoise()) await ensureRnnoise();
  routeMic();
};
$('sensitivity').oninput = (e) => {
  settings.sensitivity = Number(e.target.value);
  saveSettings();
  renderVoiceSettings();
};
// como eu quero receber as telas: vale para todas, e quem transmite muda o envio só para mim, na hora
$('stream-quality').onchange = (e) => setWatchQuality(e.target.value);
function setWatchQuality(key) {
  settings.watchQuality = key;
  saveSettings();
  $('stream-quality').value = key;
  document.querySelectorAll('.quality-btn').forEach((b) => (b.textContent = qualityLabel()));
  for (const peerId of watching.keys()) socket.emit('signal', { to: peerId, data: { quality: key } });
}
const qualityLabel = () => '⚙ ' + watchQualityKey().replace('p', 'p ');
function showQualityMenu(e) {
  e.stopPropagation();
  showMenu(e, [
    { label: 'Assistir em', header: true },
    ...Object.keys(STREAM_QUALITY).map((key) => ({
      label: key.replace('p', 'p · ') + ' fps' + (key === '1080p30' ? ' (recomendado)' : ''),
      checked: key === watchQualityKey(),
      action: () => setWatchQuality(key),
    })),
  ]);
}
$('opt-sounds').onchange = (e) => {
  settings.sounds = e.target.checked;
  saveSettings();
  if (settings.sounds) playSound('join');
};
$('opt-notifs').onchange = (e) => {
  settings.notifications = e.target.checked;
  saveSettings();
  if (settings.notifications) askNotificationPermission(); // a escolha foi um clique, então o navegador deixa pedir
};
// iniciar com o Windows: só existe no app, e o da Microsoft Store deixa a escolha com o Windows
const autoStart = window.aziladoDesktop?.autoStart;
if (autoStart) {
  autoStart.get().then((state) => {
    if (!state) return;
    $('autostart-section').classList.remove('hidden');
    $('autostart-switch').classList.toggle('hidden', state.store);
    $('autostart-hint').classList.toggle('hidden', state.store);
    $('autostart-store').classList.toggle('hidden', !state.store);
    $('opt-autostart').checked = !!state.enabled;
  }).catch(() => {});
  $('opt-autostart').onchange = (e) => {
    const wanted = e.target.checked;
    autoStart.set(wanted).then((state) => {
      e.target.checked = state ? state.enabled : !wanted;
    }).catch(() => { e.target.checked = !wanted; });
  };
  $('autostart-open').onclick = () => autoStart.openSettings();
}
$('ptt').onchange = (e) => {
  settings.ptt = e.target.checked;
  pttHeld = false;
  if (settings.ptt && !settings.pttKey) recordingPttKey = true;
  saveSettings();
  renderVoiceSettings();
};
$('ptt-key').onclick = () => {
  recordingPttKey = true;
  renderVoiceSettings();
};
$('btn-voice-settings').onclick = openVoiceSettings;
$('btn-settings').onclick = openVoiceSettings;
$('voice-settings-close').onclick = closeVoiceSettings;
$('voice-settings').addEventListener('mousedown', (e) => e.target === $('voice-settings') && closeVoiceSettings());

// ---------- volume de cada participante (só para mim) ----------
const VOLUME_KEY = 'azilado-volumes';
let peerVolumes = {};
try { peerVolumes = JSON.parse(localStorage.getItem(VOLUME_KEY)) || {}; } catch {}
// o som da transmissão tem volume separado do da voz da pessoa
const STREAM_VOLUME_KEY = 'azilado-volumes-transmissao';
let streamVolumes = {};
try { streamVolumes = JSON.parse(localStorage.getItem(STREAM_VOLUME_KEY)) || {}; } catch {}

// Até 100% o volume é do próprio <audio> (melhor para o cancelamento de eco). Acima disso o
// <audio> não alcança, então o som passa a sair por um ganho do Web Audio; o <audio> continua
// tocando mudo porque o Chrome só entrega o áudio da chamada ao Web Audio assim.
function applyPeerVolume(audio) {
  if (!audio.srcObject) return;
  const u = voiceUser(audio.dataset.peer);
  const isScreen = !!u?.screenId && u.screenId === audio.dataset.stream;
  const peer = u ? ((isScreen ? streamVolumes : peerVolumes)[u.userId] ?? 100) : 100;
  const volume = (peer / 100) * (settings.speakerVolume / 100);
  if (volume <= 1 && !audio.boost) {
    audio.volume = volume;
    audio.muted = deafened;
    return;
  }
  if (!audio.boost) {
    audioCtx ||= new AudioContext({ sampleRate: 48000 });
    audioCtx.resume();
    audioCtx.setSinkId?.(settings.speakerId).catch(() => {});
    audio.boost = new GainNode(audioCtx);
    audio.boostSource = audioCtx.createMediaStreamSource(audio.srcObject);
    audio.boostSource.connect(audio.boost).connect(audioCtx.destination);
  }
  audio.muted = true;
  audio.boost.gain.value = deafened ? 0 : volume;
}

function removeAudio(audio) {
  audio.boostSource?.disconnect();
  audio.boost?.disconnect();
  audio.remove();
}

function applySpeaker(audio) {
  audio.setSinkId?.(settings.speakerId).catch(() => {});
}

function setPeerVolume(userId, percent) {
  peerVolumes[userId] = percent;
  try { localStorage.setItem(VOLUME_KEY, JSON.stringify(peerVolumes)); } catch {}
  document.querySelectorAll('#audio-sink audio').forEach(applyPeerVolume);
}

function setStreamVolume(userId, percent) {
  streamVolumes[userId] = percent;
  try { localStorage.setItem(STREAM_VOLUME_KEY, JSON.stringify(streamVolumes)); } catch {}
  document.querySelectorAll('#audio-sink audio').forEach(applyPeerVolume);
}

function voiceUserMenu(e, u, channelId) {
  const items = [...photoMenuItem(u.avatar)];
  if (u.id !== myId && u.userId !== myUserId) {
    items.push({ label: 'Enviar mensagem', action: () => openDm(u.userId, { name: u.name, color: u.color, avatar: u.avatar }) });
    items.push({ label: 'Mudar apelido', action: () => editNickname(u.userId, u.name) });
    items.push({ label: 'Volume do usuário', header: true });
    items.push({ slider: true, value: peerVolumes[u.userId] ?? 100, onInput: (v) => setPeerVolume(u.userId, v) });
  }
  if (serverRole() === 'admin') {
    const targets = channels.voice.filter((c) => c.id !== channelId && c.serverId === serverOfChannel(channelId));
    if (targets.length) items.push({ label: 'Mover para', header: true });
    for (const c of targets) {
      items.push({
        label: (c.afk ? '💤 ' : '🔊 ') + c.name,
        action: () => socket.emit('move-user', { socketId: u.id, channelId: c.id }, showActionError),
      });
    }
    items.push({ separator: true });
    items.push({
      label: 'Desconectar',
      danger: true,
      action: () => socket.emit('move-user', { socketId: u.id, channelId: null }, showActionError),
    });
  }
  showMenu(e, items);
}

// ---------- WebRTC (perfect negotiation) ----------
function createPeer(peerId) {
  if (peers.has(peerId)) return peers.get(peerId);
  // garante que o áudio que vou mandar para quem chegou não está parado
  audioCtx?.resume().catch(() => {});
  const pc = new RTCPeerConnection({ iceServers });
  // watching: essa pessoa pediu para assistir a minha tela (só ela recebe o vídeo)
  const peer = { id: peerId, pc, polite: myId > peerId, makingOffer: false, ignoreOffer: false, watching: false, senders: { screen: [], camera: [] } };
  peers.set(peerId, peer);

  sendStream?.getTracks().forEach((t) => prioritizeVoice(pc, pc.addTrack(t, sendStream)));
  if (cameraStream) addStreamToPeer(peer, cameraStream, 'camera');

  pc.onnegotiationneeded = async () => {
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      socket.emit('signal', { to: peerId, data: { description: pc.localDescription, v: VOICE_PROTOCOL } });
      clearTimeout(peer.offerTimer);
      peer.offerTimer = setTimeout(() => recoverStuckOffer(peer), OFFER_TIMEOUT_MS);
    } catch (err) {
      console.error(err);
    } finally {
      peer.makingOffer = false;
    }
  };

  pc.onsignalingstatechange = () => {
    if (pc.signalingState === 'stable') peer.offerRetries = 0;
  };

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) socket.emit('signal', { to: peerId, data: { candidate } });
  };

  pc.ontrack = ({ track, streams }) => {
    const stream = streams[0] || new MediaStream([track]);
    // a tela pode chegar depois de eu já ter parado de assistir
    if (voiceUser(peerId)?.screenId === stream.id && watching.get(peerId) !== stream.id) return;
    if (track.kind === 'video') {
      // o id do stream é o mesmo dos dois lados, e diz se é a tela ou a câmera da pessoa
      addVideoTile(peerId, stream, false, track);
    } else {
      // o id da faixa se repete entre conexões (o sendStream de cada um é o mesmo a sessão toda), então
      // um <audio> antigo de quem caiu e voltou não pode bloquear a faixa nova
      const old = document.querySelector(`audio[data-track="${CSS.escape(track.id)}"]`);
      if (old?.srcObject?.getAudioTracks()[0] === track) return;
      if (old) removeAudio(old);
      const audio = document.createElement('audio');
      audio.autoplay = true;
      audio.dataset.peer = peerId;
      audio.dataset.track = track.id;
      audio.dataset.stream = stream.id;
      audio.srcObject = new MediaStream([track]);
      applyPeerVolume(audio);
      applySpeaker(audio);
      $('audio-sink').appendChild(audio);
      // no navegador o autoplay pode ser bloqueado e a pessoa não ouve ninguém; tenta de novo no próximo clique
      audio.play().catch(() => {
        document.addEventListener('pointerdown', () => audio.play().catch(() => {}), { once: true });
      });
      track.onended = () => removeAudio(audio);
    }
  };

  watchConnect(peer);
  pc.onconnectionstatechange = () => {
    clearTimeout(peer.iceTimer);
    if (pc.connectionState === 'connected') {
      clearTimeout(peer.connectTimer);
      peer.connectRetries = 0;
    }
    if (pc.connectionState === 'failed') pc.restartIce();
    // 'disconnected' costuma ser oscilação e volta sozinho; passando de 5 s, refaz a conexão em vez de
    // esperar o 'failed', que demora bem mais (e a voz e a tela ficam paradas nesse tempo)
    if (pc.connectionState === 'disconnected') {
      peer.iceTimer = setTimeout(() => pc.connectionState === 'disconnected' && pc.restartIce(), 5000);
    }
  };

  return peer;
}

// Conexão que nunca conecta fica parada em 'new' para sempre: ela não chega a 'failed', então nada acima
// a recupera, e as duas pessoas ficam na mesma sala sem se ouvir até alguém sair e entrar. Acontecia quando
// as duas pontas ofereciam ao mesmo tempo (quem chega e quem já estava): os candidatos da oferta desfeita se
// perdiam e o Chrome não manda de novo. Passando do prazo, refaz a parte da rede com credenciais novas.
const CONNECT_TIMEOUT_MS = 8000;
const CONNECT_MAX_RETRIES = 6;
function watchConnect(peer) {
  clearTimeout(peer.connectTimer);
  peer.connectTimer = setTimeout(() => {
    const { pc } = peer;
    if (pc.connectionState === 'connected' || pc.connectionState === 'closed' || peers.get(peer.id) !== peer) return;
    peer.connectRetries = (peer.connectRetries || 0) + 1;
    if (peer.connectRetries > CONNECT_MAX_RETRIES) return;
    console.warn('Conexão de voz não abriu; refazendo a rede', peer.connectRetries);
    pc.restartIce();
    watchConnect(peer);
  }, CONNECT_TIMEOUT_MS * Math.min(peer.connectRetries || 1, 3));
}

// candidato que chega antes da descrição do outro lado (a oferta dele ainda está sendo aplicada, ou uma
// colisão foi resolvida) não pode ser jogado fora: fica guardado e entra assim que houver descrição
async function flushCandidates(peer) {
  const list = peer.pendingCandidates || [];
  peer.pendingCandidates = [];
  for (const c of list) await peer.pc.addIceCandidate(c).catch(() => {});
}

// Oferta que nunca foi respondida (perdeu-se ou o outro lado não conseguiu aplicar) deixa a conexão em
// have-local-offer: o navegador não negocia mais nada nesse estado e, do lado "impolite", ainda ignora
// as ofertas do outro. A voz continua funcionando, mas a tela nunca abre. Desfaz a oferta e o navegador
// pede uma negociação nova sozinho. O limite evita repetir para sempre uma oferta que o outro lado rejeita.
const OFFER_TIMEOUT_MS = 5000;
const OFFER_MAX_RETRIES = 5;
async function recoverStuckOffer(peer) {
  const { pc } = peer;
  if (pc.signalingState !== 'have-local-offer') return;
  peer.offerRetries = (peer.offerRetries || 0) + 1;
  if (peer.offerRetries > OFFER_MAX_RETRIES) return;
  console.warn('Oferta sem resposta; negociando de novo');
  // o contador zera ao voltar ao estado estável, e aqui é exatamente isso que acontece: guarda antes
  const retries = peer.offerRetries;
  try {
    await pc.setLocalDescription({ type: 'rollback' });
  } catch (err) {
    console.error('Erro ao desfazer a oferta:', err);
  }
  peer.offerRetries = retries;
}

// ---------- voz robótica: refaz a conexão com quem está chegando picotado ----------
// A voz robótica sumia ao sair e entrar na sala, sem trocar de internet nem de microfone: o problema fica preso
// na conexão com aquela pessoa (buffer de áudio, estimativa de banda). Enquanto a pessoa fala, mede quanto do
// áudio o navegador teve que inventar (pacote que não chegou) ou esticar/encolher (buffer desregulado), que é o
// que soa robótico. Ruim por uns 6 s seguidos: refaz só essa conexão, como sair e entrar, e avisa o servidor
// com os números para a gente saber a causa.
const HEALTH_INTERVAL_MS = 2000;
const HEALTH_BAD_RATIO = 0.08;
const HEALTH_BAD_ROUNDS = 3;
const HEALTH_RESET_GAP_MS = 60000;
const HEALTH_SPEAKING_LEVEL = 0.01; // ~ -40 dB: abaixo disso é silêncio e o que se inventa nem se ouve
const HEALTH_RESET_MAX_GAP_MS = 10 * 60000;
const lastPeerReset = new Map(); // peerId -> { at: quando a conexão foi refeita, n: quantas vezes seguidas }
// internet ruim de verdade não melhora refazendo: cada vez seguida espera o dobro (1, 2, 4, 8 min, até 10)
function resetGap(peerId) {
  const r = lastPeerReset.get(peerId);
  return r ? Math.min(HEALTH_RESET_GAP_MS * 2 ** (r.n - 1), HEALTH_RESET_MAX_GAP_MS) : 0;
}
let healthTimer = null;
let healthRunning = false; // PC lento: a medição anterior ainda não acabou

// compara duas leituras do inbound-rtp da voz de uma pessoa
function audioHealth(prev, cur) {
  const total = cur.totalSamplesReceived - prev.totalSamplesReceived;
  if (!(total > 0)) return null;
  const concealed = (cur.concealedSamples - prev.concealedSamples) - ((cur.silentConcealedSamples || 0) - (prev.silentConcealedSamples || 0));
  const stretched = ((cur.insertedSamplesForDeceleration || 0) - (prev.insertedSamplesForDeceleration || 0))
    + ((cur.removedSamplesForAcceleration || 0) - (prev.removedSamplesForAcceleration || 0));
  const seconds = (cur.totalSamplesDuration - prev.totalSamplesDuration) || total / 48000;
  const level = Math.sqrt(Math.max(0, cur.totalAudioEnergy - prev.totalAudioEnergy) / seconds);
  const lost = (cur.packetsLost || 0) - (prev.packetsLost || 0);
  const got = (cur.packetsReceived || 0) - (prev.packetsReceived || 0);
  return {
    bad: Math.max(0, concealed + stretched) / total,
    speaking: level > HEALTH_SPEAKING_LEVEL,
    loss: lost + got > 0 ? Math.max(0, lost) / (lost + got) : 0,
    jitterMs: Math.round((cur.jitter || 0) * 1000),
  };
}

// a faixa de voz (não a do som da tela) que vem dessa pessoa
function voiceReceiver(peerId, pc) {
  const screenId = voiceUser(peerId)?.screenId;
  return pc.getReceivers().find((r) => {
    if (r.track?.kind !== 'audio') return false;
    const el = document.querySelector(`#audio-sink audio[data-track="${CSS.escape(r.track.id)}"]`);
    return el && el.dataset.peer === peerId && el.dataset.stream !== screenId;
  });
}

async function checkVoiceHealth() {
  for (const [peerId, peer] of peers) {
    if (peer.pc.connectionState !== 'connected') continue;
    const receiver = voiceReceiver(peerId, peer.pc);
    if (!receiver) continue;
    let cur = null;
    try {
      (await receiver.getStats()).forEach((r) => { if (r.type === 'inbound-rtp') cur = r; });
    } catch { continue; }
    if (!cur || peers.get(peerId) !== peer) continue;
    const h = peer.lastAudioStats && audioHealth(peer.lastAudioStats, cur);
    peer.lastAudioStats = cur;
    if (!h || !h.speaking) continue; // calado não conta nem a favor nem contra
    peer.badRounds = h.bad > HEALTH_BAD_RATIO ? (peer.badRounds || 0) + 1 : 0;
    if (peer.badRounds < HEALTH_BAD_ROUNDS) continue;
    peer.badRounds = 0;
    const route = await routeOf(peer.pc);
    const diag = { bad: Math.round(h.bad * 100), loss: Math.round(h.loss * 100), jitterMs: h.jitterMs, route, peers: peers.size };
    // com tela envolvida, refazer a conexão derrubaria a transmissão: só registra
    const screen = peer.watching || watching.has(peerId);
    const old = !(peer.remoteProtocol >= 2); // app antigo do outro lado: refazer quebraria a conexão
    const recent = Date.now() - (lastPeerReset.get(peerId)?.at || 0) < resetGap(peerId);
    socket.emit('voice-diag', { ...diag, action: screen ? 'tela' : old ? 'antigo' : recent ? 'recente' : 'refaz' });
    if (!screen && !old && !recent) resetPeer(peerId);
  }
}

// rota da conexão: direta (host), pelo roteador (srflx) ou pelo TURN (relay)
async function routeOf(pc) {
  try {
    const stats = await pc.getStats();
    let pair = null;
    stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId); });
    const local = pair && stats.get(pair.localCandidateId);
    const remote = pair && stats.get(pair.remoteCandidateId);
    return local ? `${local.candidateType}/${remote?.candidateType}` : '?';
  } catch {
    return '?';
  }
}

// Refaz a conexão com essa pessoa do zero. Só um lado faz (o não "polite"), para os dois não ofertarem
// juntos de novo; o outro só pede. O aviso "reset" chega antes da oferta nova (o socket mantém a ordem).
function resetPeer(peerId) {
  const peer = peers.get(peerId);
  if (!peer || !currentVoice || !(peer.remoteProtocol >= 2)) return;
  const last = lastPeerReset.get(peerId);
  // passou muito tempo bem desde a última: a contagem recomeça
  const n = last && Date.now() - last.at < resetGap(peerId) + HEALTH_RESET_MAX_GAP_MS ? last.n + 1 : 1;
  lastPeerReset.set(peerId, { at: Date.now(), n });
  if (peer.polite) {
    socket.emit('signal', { to: peerId, data: { resetReq: true } });
    return;
  }
  socket.emit('signal', { to: peerId, data: { reset: true } });
  closePeer(peerId);
  createPeer(peerId);
}

function startVoiceHealth() {
  clearInterval(healthTimer);
  healthTimer = setInterval(() => {
    if (healthRunning) return;
    healthRunning = true;
    checkVoiceHealth().catch(() => {}).finally(() => { healthRunning = false; });
  }, HEALTH_INTERVAL_MS);
}

function stopVoiceHealth() {
  clearInterval(healthTimer);
  healthTimer = null;
  lastPeerReset.clear();
}

// a voz divide a conexão com as telas; sem prioridade, quando a internet enche os pacotes de voz
// se perdem junto com os de vídeo e a voz fica robotizada
function prioritizeVoice(pc, sender) {
  preferRed(pc.getTransceivers().find((t) => t.sender === sender));
  const params = sender.getParameters();
  if (!params.encodings?.length) return;
  params.encodings.forEach((e) => {
    e.priority = 'high';
    e.networkPriority = 'high';
  });
  sender.setParameters(params).catch(() => {});
}

// RED manda cada pedaço de áudio de novo junto com o seguinte: se um pacote se perde, o próximo cobre
// e a voz não picota (custa o dobro de taxa, que no áudio é pouco). Quem oferece RED primeiro faz os
// dois lados usarem; se o navegador não tiver RED, fica tudo como antes.
function preferRed(transceiver) {
  const codecs = RTCRtpReceiver.getCapabilities?.('audio')?.codecs || [];
  if (!transceiver || !codecs.some((c) => c.mimeType === 'audio/red')) return;
  try {
    transceiver.setCodecPreferences([...codecs].sort((a, b) => (b.mimeType === 'audio/red') - (a.mimeType === 'audio/red')));
  } catch {}
}

function closePeer(peerId) {
  const peer = peers.get(peerId);
  if (!peer) return;
  clearTimeout(peer.iceTimer);
  clearTimeout(peer.offerTimer);
  clearTimeout(peer.connectTimer);
  peer.pc.close();
  peers.delete(peerId);
  refreshScreenBitrates();
  updateViewerCount();
  watching.delete(peerId);
  clearWatchRetry(peerId);
  document.querySelectorAll(`[data-peer="${CSS.escape(peerId)}"]`).forEach((el) =>
    el.tagName === 'AUDIO' ? removeAudio(el) : el.remove());
  updateStage();
}

// Quem chega é quem chama (join-voice devolve quem já está na sala). Quem já estava só responde: a conexão nasce
// quando a oferta chega. Se os dois chamassem juntos, um tinha que desistir da própria oferta logo de cara, e o
// Chrome às vezes nunca mais junta candidatos nessa conexão: as duas pessoas ficavam na sala sem se ouvir.
// Se a oferta não vier (perdeu-se), cria daqui mesmo depois de um tempo.
const PEER_JOIN_FALLBACK_MS = 4000;
// versão do jeito de negociar, mandada junto com cada oferta/resposta. Depois de um deploy, quem está
// transmitindo ou digitando continua um tempo com o app antigo, que não entende o 'reset': refazer a conexão
// com ele quebraria a voz dos dois. 2 = entende 'reset'/'resetReq'.
const VOICE_PROTOCOL = 2;
socket.on('peer-joined', (peerId) => {
  if (!currentVoice) return;
  const room = currentVoice;
  setTimeout(() => {
    if (currentVoice === room && !peers.has(peerId) && voiceUser(peerId)) createPeer(peerId);
  }, PEER_JOIN_FALLBACK_MS);
});

socket.on('peer-left', closePeer);

// credenciais do TURN renovadas; as conexões abertas também passam a usá-las ao reconectar
socket.on('ice-servers', (list) => {
  if (!list?.length) return;
  iceServers = list;
  for (const { pc } of peers.values()) {
    try { pc.setConfiguration({ ...pc.getConfiguration(), iceServers: list }); } catch {}
  }
});

socket.on('signal', async ({ from, data }) => {
  if (!currentVoice) return;
  if (data.statsReq) {
    const p = peers.get(from);
    if (p) screenSenderStats(p).then((stats) => stats && socket.emit('signal', { to: from, data: { senderStats: stats } })).catch(() => {});
    return;
  }
  if (data.senderStats) {
    const p = peers.get(from);
    if (p) p.senderStats = { ...data.senderStats, at: Date.now() };
    return;
  }
  // o outro lado vai refazer a conexão: fecho a minha e a nova nasce com a oferta que vem logo atrás
  if (data.reset) return closePeer(from);
  if (data.resetReq) {
    const p = peers.get(from);
    if (p && !p.polite && Date.now() - (lastPeerReset.get(from)?.at || 0) > 10000) resetPeer(from);
    return;
  }
  const peer = peers.get(from) || createPeer(from);
  const { pc } = peer;
  if (Number.isInteger(data.v)) peer.remoteProtocol = data.v;
  if (data.quality in STREAM_QUALITY) {
    peer.quality = data.quality;
    if (!('watch' in data)) return applyPeerQuality(peer);
  }
  if ('watch' in data) return setWatching(peer, !!data.watch, !!data.retry);
  try {
    if (data.description) {
      // enquanto a resposta à minha oferta está sendo aplicada, o estado ainda parece have-local-offer,
      // mas não há colisão nenhuma. Sem essa exceção o lado "impolite" ignorava uma oferta válida e o
      // outro ficava esperando para sempre (é a tela que não abria só para uma pessoa)
      const ready = !peer.makingOffer && (pc.signalingState === 'stable' || peer.applyingAnswer);
      const collision = data.description.type === 'offer' && !ready;
      peer.ignoreOffer = !peer.polite && collision;
      if (peer.ignoreOffer) return;
      peer.applyingAnswer = data.description.type === 'answer';
      try {
        await pc.setRemoteDescription(tuneRemoteDescription(data.description, pc));
      } finally {
        peer.applyingAnswer = false;
      }
      if (data.description.type === 'offer') {
        await pc.setLocalDescription();
        socket.emit('signal', { to: from, data: { description: pc.localDescription, v: VOICE_PROTOCOL } });
      }
      await flushCandidates(peer);
    } else if (data.candidate) {
      if (!pc.remoteDescription) {
        (peer.pendingCandidates ||= []).push(data.candidate);
        return;
      }
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (err) {
        // candidato de uma oferta que eu ignorei ou de uma rede já refeita: não serve mais, e tudo bem
        if (!peer.ignoreOffer && pc.remoteDescription) console.warn('Candidato recusado:', err.message);
      }
    }
  } catch (err) {
    console.error('Erro de sinalização:', err);
  }
});

// O WebRTC começa estimando ~300 kbps e só vai subindo aos poucos, por isso a tela abria em 320x180
// e levava vários segundos para ficar nítida mesmo com internet boa. Aqui a conexão já começa em
// 4 Mbps (e não desce abaixo de 600 kbps); se a internet não aguentar, ele baixa sozinho.
// Vai na descrição recebida porque é ela que configura o lado que envia o vídeo.
const START_BITRATE_KBPS = 4000;
const MIN_BITRATE_KBPS = 600;
// O Chrome manda o Opus a ~32 kbps, pensado para telefone. A voz vai a 64 kbps e o áudio da tela
// (som do jogo, que chegava abafado) a 128 kbps. Também vale na descrição recebida, por seção (mid),
// para saber qual faixa minha é a da tela.
const VOICE_OPUS_KBPS = 64;
const SCREEN_OPUS_KBPS = 128;
function tuneRemoteDescription(description, pc) {
  if (!description.sdp || description.sdp.includes('x-google-start-bitrate')) return description;
  const params = `x-google-start-bitrate=${START_BITRATE_KBPS};x-google-min-bitrate=${MIN_BITRATE_KBPS}`;
  const lines = description.sdp.split('\r\n');
  const videoPts = new Set();
  const opusPts = new Set();
  for (const line of lines) {
    const m = /^a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\//i.exec(line);
    if (m) videoPts.add(m[1]);
    const o = /^a=rtpmap:(\d+) opus\//i.exec(line);
    if (o) opusPts.add(o[1]);
  }
  const screenAudio = screenStream?.getAudioTracks() || [];
  // cada seção (m=) é uma faixa; o mid diz qual faixa minha ela configura
  const sections = [[]];
  for (const line of lines) {
    if (line.startsWith('m=')) sections.push([]);
    sections.at(-1).push(line);
  }
  const out = [];
  for (const section of sections) {
    const mid = section.map((l) => /^a=mid:(.+)$/.exec(l)?.[1]).find(Boolean);
    const track = mid != null && pc.getTransceivers().find((t) => t.mid === mid)?.sender.track;
    const kbps = track && screenAudio.includes(track) ? SCREEN_OPUS_KBPS : VOICE_OPUS_KBPS;
    for (const line of section) {
      const fmtp = /^a=fmtp:(\d+) /.exec(line);
      if (fmtp && opusPts.has(fmtp[1]) && !line.includes('maxaveragebitrate')) {
        out.push(`${line};maxaveragebitrate=${kbps * 1000}`);
      } else {
        out.push(fmtp && videoPts.has(fmtp[1]) ? `${line};${params}` : line);
      }
      // VP8 normalmente não tem linha fmtp, então cria uma
      const rtpmap = /^a=rtpmap:(\d+) /.exec(line);
      if (rtpmap && videoPts.has(rtpmap[1]) && !lines.some((l) => l.startsWith(`a=fmtp:${rtpmap[1]} `))) {
        out.push(`a=fmtp:${rtpmap[1]} ${params}`);
      }
    }
  }
  return { type: description.type, sdp: out.join('\r\n') };
}

// ---------- vídeo: tela e câmera ----------
let cameraStream = null;
// a câmera/tela demoram a abrir; sem isso, um segundo clique abria outra e ela ficava presa
let startingVideo = { screen: false, camera: false };

// qualidade máxima de envio: tela a 60 fps com bitrate alto o bastante para jogo. Era 15 Mbps, mas
// quem assiste várias telas recebe a soma de todas; com 3 transmissões a internet de quem assistia
// enchia e a voz ficava robotizada
const VIDEO_ENCODING = {
  screen: { maxFramerate: 60, maxBitrate: 8_000_000 },
  camera: { maxFramerate: 30, maxBitrate: 2_500_000 },
};
// Quem transmite sempre captura no máximo (1080p a 60 fps) e quem assiste escolhe como quer receber.
// Cada pessoa tem a sua própria conexão, então o envio para cada uma segue o pedido dela. O padrão é
// 1080p a 30 fps: com o jogo pesado, a 60 fps o codificador da placa caía a 5 fps.
const STREAM_QUALITY = {
  // taxa com folga: girando a câmera no jogo, o codificador da placa gera quadros enormes e, com 6 Mbps
  // em 1080p30, o WebRTC descartava quadros até 0 fps para não passar do alvo
  '720p30': { width: 1280, height: 720, fps: 30, bitrate: 5_000_000 },
  '720p60': { width: 1280, height: 720, fps: 60, bitrate: 8_000_000 },
  '1080p30': { width: 1920, height: 1080, fps: 30, bitrate: 10_000_000 },
  '1080p60': { width: 1920, height: 1080, fps: 60, bitrate: 14_000_000 },
};
const DEFAULT_WATCH_QUALITY = '1080p30';
const watchQualityKey = () => (settings.watchQuality in STREAM_QUALITY ? settings.watchQuality : DEFAULT_WATCH_QUALITY);
// quem ainda está com o app antigo não pede nada e recebe o padrão
const peerQuality = (peer) => STREAM_QUALITY[peer.quality] || STREAM_QUALITY[DEFAULT_WATCH_QUALITY];
// envio da minha tela para essa pessoa: o que ela pediu, mais o degrau da redução automática
// Cada pessoa assistindo recebe um envio próprio, e todos saem pelo mesmo upload. Com a taxa cheia
// para cada uma, 3 pessoas a 10 Mbps enchiam o upload e travavam todas juntas; o total é dividido.
const SCREEN_UPLOAD_BUDGET = 20_000_000;
const screenWatchers = () => Math.max(1, [...peers.values()].filter((p) => p.senders.screen.length).length);
function screenEncodingFor(peer) {
  const q = peerQuality(peer);
  const height = (screenSteady?.source || screenStream?.getVideoTracks()[0])?.getSettings().height || q.height;
  return {
    maxFramerate: q.fps,
    maxBitrate: Math.min(q.bitrate, Math.floor(SCREEN_UPLOAD_BUDGET / screenWatchers())),
    scaleResolutionDownBy: Math.max(1, height / q.height) * SCREEN_SCALES[peer.screenAdapt?.step || 0],
  };
}
// a pessoa trocou a qualidade enquanto assiste: volta ao degrau cheio da qualidade nova
function applyPeerQuality(peer) {
  const sender = peer.senders.screen.find((s) => s.track?.kind === 'video');
  if (!sender) return;
  peer.screenAdapt = null;
  const params = sender.getParameters();
  if (!params.encodings?.length) return;
  Object.assign(params.encodings[0], screenEncodingFor(peer));
  sender.setParameters(params).catch(() => {});
}

// H.264 costuma ter codificador na placa de vídeo; o VP8 padrão roda no processador e, com o jogo
// aberto, não dá conta de 1080p a 60 fps (cai o fps e a imagem fica borrada)
const CODEC_ORDER = ['video/H264', 'video/VP9', 'video/VP8', 'video/AV1'];
// Dentro do H264, o Chrome só usa a placa de vídeo nos perfis High (64) e Main (4d); o Constrained
// Baseline (42e0), que é o que ele escolhe sozinho, vai para o OpenH264 no processador e não passa
// de ~30 fps em 1080p com o jogo aberto. Os perfis High/Main só aparecem se a placa der conta.
const H264_PROFILE_ORDER = ['64', '4d', '42e0', '42'];
function preferredCodecs() {
  const codecs = RTCRtpSender.getCapabilities?.('video')?.codecs || [];
  const rank = (c) => {
    const i = CODEC_ORDER.indexOf(c.mimeType);
    if (i < 0) return CODEC_ORDER.length * 10;
    const profile = /profile-level-id=([0-9a-f]+)/i.exec(c.sdpFmtpLine || '')?.[1]?.toLowerCase() || '';
    const p = H264_PROFILE_ORDER.findIndex((prefix) => profile.startsWith(prefix));
    return i * 10 + (p < 0 ? H264_PROFILE_ORDER.length : p);
  };
  return [...codecs].sort((a, b) => rank(a) - rank(b));
}

function addStreamToPeer(peer, stream, kind) {
  if (kind === 'screen') peer.screenAdapt = null;
  for (const track of stream.getTracks()) {
    const sendEncodings = track.kind === 'video' ? [kind === 'screen' ? screenEncodingFor(peer) : VIDEO_ENCODING[kind]] : undefined;
    const transceiver = peer.pc.addTransceiver(track, { direction: 'sendonly', streams: [stream], sendEncodings });
    if (track.kind === 'audio') preferRed(transceiver);
    if (track.kind === 'video') {
      try { transceiver.setCodecPreferences(preferredCodecs()); } catch {}
      // na tela, a resolução fica sempre cheia; se faltar internet ou processador, cai só o fps.
      // ('maintain-framerate' chegava a 320x180 e o 'balanced', com o jogo pesando o processador,
      // descia para 960x540 a 12 fps — mesmo em rede local sem nenhuma perda)
      if (kind === 'screen') {
        const { sender } = transceiver;
        const params = sender.getParameters();
        params.degradationPreference = 'maintain-resolution';
        sender.setParameters(params).catch(() => {});
      }
    }
    peer.senders[kind].push(transceiver.sender);
  }
}

function removeStreamFromPeer(peer, kind) {
  peer.senders[kind].forEach((s) => {
    try { peer.pc.removeTrack(s); } catch {}
  });
  peer.senders[kind] = [];
}

function removeStreamFromPeers(kind) {
  for (const peer of peers.values()) removeStreamFromPeer(peer, kind);
}

// Com 'maintain-resolution', quando falta internet ou processador o WebRTC só corta o fps, e chegava
// a 1 fps em 1080p. Então, quando o envio fica abaixo de 20 fps por 2 s por falta de internet, a
// resolução desce um degrau (1080p → 720p → 540p). Fora isso a qualidade fica a que a pessoa pediu:
// reduzir por causa do jogo ou do codificador deixava a tela presa em 720p sem ganhar fps. Com a
// internet de volta, sobe de novo, mas cada recaída dobra a espera para não ficar subindo e caindo.
const SCREEN_SCALES = [1, 1.5, 2];
let screenAdaptTimer = null;
function adaptScreenQuality() {
  const now = Date.now();
  for (const peer of peers.values()) {
    const sender = peer.senders.screen.find((s) => s.track?.kind === 'video');
    if (!sender) continue;
    sender.getStats().then((report) => {
      const out = [...report.values()].find((s) => s.type === 'outbound-rtp');
      if (!out) return;
      const a = (peer.screenAdapt ??= { step: 0, lowSince: 0, goodSince: 0, upWait: 15000, changedAt: 0, resets: 0 });
      // O codificador da placa (D3D12) às vezes trava de vez, quase sempre logo depois de mudar a
      // resolução: os quadros chegam e sai 0 fps. Como a tela repete quadros (steadyFrameRate), sempre
      // deveria sair algo; 3 s parado, desliga e religa o envio, o que obriga a abrir o codificador de novo.
      const encoded = out.framesEncoded || 0;
      a.stuckSince = screenSteady && encoded === a.encoded ? a.stuckSince || now : 0;
      a.encoded = encoded;
      if (a.stuckSince && now - a.stuckSince >= 3000) {
        a.stuckSince = 0;
        a.changedAt = now;
        a.resets++;
        console.warn('Codificador da tela travou; reiniciando');
        const off = sender.getParameters();
        if (!off.encodings?.length) return;
        off.encodings[0].active = false;
        sender.setParameters(off).then(() => {
          const on = sender.getParameters();
          on.encodings[0].active = true;
          return sender.setParameters(on);
        }).catch(() => {});
        return;
      }
      // o fps medido leva uns segundos para refletir a resolução nova; sem esperar, pulava o 720p
      if (now - a.changedAt < 4000) return;
      const fps = out.framesPerSecond || 0;
      const target = peerQuality(peer).fps;
      const noInternet = out.qualityLimitationReason === 'bandwidth';
      // lento: abaixo de 2/3 do fps escolhido (20 fps a 30, 40 a 60) por falta de internet
      a.lowSince = fps < target * 0.67 && noInternet ? a.lowSince || now : 0;
      a.goodSince = !noInternet ? a.goodSince || now : 0;
      let step = a.step;
      if (a.lowSince && now - a.lowSince >= 2000 && step < SCREEN_SCALES.length - 1) {
        step++;
        // caiu de novo logo depois de subir: espera mais antes de tentar outra vez
        if (a.raisedAt && now - a.raisedAt < a.upWait + 5000) a.upWait = Math.min(a.upWait * 2, 240000);
      } else if (a.goodSince && now - a.goodSince >= a.upWait && step > 0) {
        step--;
        a.raisedAt = now;
      }
      if (step === a.step) return;
      a.step = step;
      a.changedAt = now;
      a.lowSince = a.goodSince = 0;
      const params = sender.getParameters();
      if (!params.encodings?.length) return;
      Object.assign(params.encodings[0], screenEncodingFor(peer));
      sender.setParameters(params).catch(() => {});
    }).catch(() => {});
  }
}

// alguém começou/parou de assistir a minha tela
// retry: a pessoa pediu e o vídeo não apareceu para ela. Mesmo que aqui pareça estar enviando, refaz o envio,
// porque só uma faixa nova dispara o ontrack do outro lado
function setWatching(peer, value, retry = false) {
  peer.watching = value;
  if (value && retry && screenStream) {
    peer.offerRetries = 0;
    removeStreamFromPeer(peer, 'screen');
    recoverStuckOffer(peer);
  }
  if (value && screenStream && !peer.senders.screen.length) addStreamToPeer(peer, screenStream, 'screen');
  if (!value) removeStreamFromPeer(peer, 'screen');
  refreshScreenBitrates();
  updateViewerCount();
}

// entrou ou saiu alguém assistindo: refaz a divisão do upload entre os outros
function refreshScreenBitrates() {
  for (const peer of peers.values()) {
    const sender = peer.senders.screen.find((s) => s.track?.kind === 'video');
    if (!sender) continue;
    const params = sender.getParameters();
    if (!params.encodings?.length) continue;
    const { maxBitrate } = screenEncodingFor(peer);
    if (params.encodings[0].maxBitrate === maxBitrate) continue;
    params.encodings[0].maxBitrate = maxBitrate;
    sender.setParameters(params).catch(() => {});
  }
}

// ---------- assistir transmissões ----------
// como no Discord, a tela dos outros só chega se eu clicar para assistir
const watching = new Map(); // peerId -> id do stream da tela que estou assistindo
// Pedi a tela e o vídeo não apareceu: peço de novo algumas vezes e, se não vier, o cartão volta a ser
// clicável. Antes ele ficava em "Carregando transmissão…" até a pessoa sair da sala.
const WATCH_RETRY_MS = 6000;
const WATCH_MAX_RETRIES = 3;
const watchRetries = new Map(); // peerId -> { timer, tries, failed }

function clearWatchRetry(peerId) {
  clearTimeout(watchRetries.get(peerId)?.timer);
  watchRetries.delete(peerId);
}

function armWatchRetry(peerId) {
  const state = watchRetries.get(peerId) || { tries: 0, failed: false };
  clearTimeout(state.timer);
  watchRetries.set(peerId, state);
  state.timer = setTimeout(() => {
    const screenId = watching.get(peerId);
    const tile = screenId && document.querySelector(`#stage .tile[data-peer="${CSS.escape(peerId)}"][data-stream="${CSS.escape(screenId)}"]`);
    // chegou = apareceu imagem. O cartão de vídeo pode abrir sem nenhum quadro ("Carregando vídeo…"):
    // antes isso contava como chegou, ninguém pedia de novo e ficava carregando até sair da sala
    const arrived = tile?.querySelector('video')?.videoWidth > 0;
    if (!screenId || arrived) return clearWatchRetry(peerId);
    if (++state.tries > WATCH_MAX_RETRIES) {
      console.warn('A transmissão não abriu depois de tentar de novo');
      state.failed = true;
      // sem tirar o cartão vazio, o "Tentar de novo" não aparece (ele só existe para tela sem cartão)
      tile?.remove();
      updateStage();
      return renderScreenInvites();
    }
    console.warn('A transmissão não abriu; pedindo de novo');
    requestScreen(peerId, true);
    armWatchRetry(peerId);
  }, WATCH_RETRY_MS);
}

function requestScreen(peerId, retry) {
  socket.emit('signal', { to: peerId, data: { watch: true, retry, quality: watchQualityKey() } });
}

function watchScreen(peerId) {
  const u = voiceUser(peerId);
  if (!u?.screenId || !peers.has(peerId)) return;
  const failed = watchRetries.get(peerId)?.failed;
  if (watching.get(peerId) === u.screenId && !failed) return;
  clearWatchRetry(peerId);
  watching.set(peerId, u.screenId);
  requestScreen(peerId, !!failed);
  armWatchRetry(peerId);
  renderScreenInvites();
}

function stopWatching(peerId) {
  const screenId = watching.get(peerId) ?? voiceUser(peerId)?.screenId;
  if (!screenId) return;
  watching.delete(peerId);
  clearWatchRetry(peerId);
  socket.emit('signal', { to: peerId, data: { watch: false } });
  const sel = `[data-peer="${CSS.escape(peerId)}"][data-stream="${CSS.escape(screenId)}"]`;
  document.querySelectorAll('#stage .tile' + sel).forEach((t) => {
    if (document.fullscreenElement === t) document.exitFullscreen();
    t.remove();
  });
  document.querySelectorAll('#audio-sink audio' + sel).forEach(removeAudio);
  renderScreenInvites();
}

// "Esconder transmissões": some com os cartões "Assistir transmissão" (fica salvo neste aparelho)
const INVITES_HIDDEN_KEY = 'azilado-transmissoes-escondidas';
let invitesHidden = false;
try { invitesHidden = localStorage.getItem(INVITES_HIDDEN_KEY) === '1'; } catch {}
$('btn-toggle-invites').onclick = () => {
  invitesHidden = !invitesHidden;
  try { localStorage.setItem(INVITES_HIDDEN_KEY, invitesHidden ? '1' : '0'); } catch {}
  renderScreenInvites();
};

// cartão "Assistir transmissão" para cada tela que eu ainda não estou vendo
function renderScreenInvites() {
  const sharers = currentVoice ? (voiceState[currentVoice] || []).filter((u) => u.screenId && u.id !== myId) : [];
  // a pessoa parou ou recomeçou a transmissão: o pedido antigo não vale mais
  for (const [peerId, screenId] of watching) {
    if (!sharers.some((u) => u.id === peerId && u.screenId === screenId)) watching.delete(peerId);
  }
  document.querySelectorAll('#stage .invite').forEach((t) => t.remove());
  // transmissões que eu não estou vendo: o botão do topo esconde os cartões delas
  const unseen = sharers.filter((u) => !document.querySelector(
    `#stage .tile[data-peer="${CSS.escape(u.id)}"][data-stream="${CSS.escape(u.screenId)}"]`));
  const toggle = $('btn-toggle-invites');
  toggle.classList.toggle('hidden', !unseen.length);
  toggle.textContent = invitesHidden ? `Mostrar transmissões (${unseen.length})` : 'Esconder transmissões';
  for (const u of sharers) {
    const sel = `#stage .tile[data-peer="${CSS.escape(u.id)}"][data-stream="${CSS.escape(u.screenId)}"]`;
    if (document.querySelector(sel) || invitesHidden) continue;
    const failed = watching.has(u.id) && watchRetries.get(u.id)?.failed;
    const loading = watching.has(u.id) && !failed;
    // pedido em aberto sem ninguém cuidando dele (o vídeo saiu do palco sem passar por stopWatching)
    if (loading && !watchRetries.has(u.id)) armWatchRetry(u.id);
    const tile = document.createElement('div');
    tile.className = 'tile invite';
    tile.dataset.peer = u.id;
    const name = document.createElement('div');
    name.className = 'invite-name';
    name.textContent = `${shownName(u.userId, u.name)} está transmitindo`;
    const btn = document.createElement('button');
    btn.className = 'invite-btn';
    btn.textContent = failed ? 'Não abriu. Tentar de novo' : loading ? 'Carregando transmissão…' : 'Assistir transmissão';
    btn.disabled = loading;
    tile.append(name, btn);
    if (!loading) tile.onclick = () => watchScreen(u.id);
    $('stage').appendChild(tile);
  }
  // a minha própria tela também só aparece se eu pedir (como no Discord)
  if (screenStream && !document.querySelector(`#stage .tile[data-peer="${CSS.escape(myId)}"][data-stream="${CSS.escape(screenStream.id)}"]`)) {
    const tile = document.createElement('div');
    tile.className = 'tile invite self-invite';
    tile.dataset.peer = myId;
    const name = document.createElement('div');
    name.className = 'invite-name';
    name.textContent = 'Você está transmitindo';
    const btn = document.createElement('button');
    btn.className = 'invite-btn';
    btn.textContent = 'Ver minha transmissão';
    tile.append(name, btn);
    tile.onclick = () => addVideoTile(myId, screenStream, true);
    $('stage').appendChild(tile);
  }
  updateViewerCount();
  updateStage();
}

// olhinho com quantas pessoas estão assistindo a minha transmissão (na minha tela e no cartão dela)
function updateViewerCount() {
  const count = screenStream ? [...peers.values()].filter((p) => p.watching).length : 0;
  const title = count === 1 ? '1 pessoa assistindo' : `${count} pessoas assistindo`;
  const sel = `#stage .tile[data-peer="${CSS.escape(myId)}"]:is(.self-invite, [data-stream="${CSS.escape(screenStream?.id || '')}"])`;
  document.querySelectorAll(sel).forEach((tile) => {
    let badge = tile.querySelector('.viewers');
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'viewers';
      badge.innerHTML = EYE_ICON + '<span></span>';
      tile.appendChild(badge);
    }
    badge.lastChild.textContent = count;
    badge.title = title;
    badge.setAttribute('aria-label', title);
  });
}

// fecha a prévia da minha tela sem parar a transmissão
function hideOwnScreen(tile) {
  if (document.fullscreenElement === tile) document.exitFullscreen();
  if (tile.popout && !tile.popout.closed) tile.popout.close();
  clearInterval(tile.statsTimer);
  tile.remove();
  renderScreenInvites();
}

$('btn-share').onclick = () => (screenStream ? stopShare() : startShare());

// Transmitindo a JANELA do jogo: em alguns jogos (o Aion 2, com antitrapaça rodando como administrador) o Windows
// para de entregar imagem nova da janela e todo mundo, até a prévia de quem transmite, vê o último quadro.
// Jogo sempre se mexe, então 6 s sem nenhum quadro novo é isso. Avisa uma vez por transmissão.
// No app 1.6+, passa sozinho para o monitor do jogo (com o som só dele) e lembra disso para esse jogo.
const SCREEN_GAMES_KEY = 'squadz-jogos-pela-tela';
let screenGames = [];
try { screenGames = JSON.parse(localStorage.getItem(SCREEN_GAMES_KEY)) || []; } catch {}
let sharingGameWindow = null; // o jogo cuja janela está sendo transmitida
let frozenWarned = false;
function checkGameCaptureFrozen() {
  if (!sharingGameWindow || frozenWarned || !screenSteady) return;
  if (performance.now() - screenSteady.lastFrameAt < 6000) return;
  frozenWarned = true;
  console.warn('A janela do jogo parou de mandar imagem');
  const game = sharingGameWindow;
  if (desktop?.gameScreen && screenSteady.replaceSource) {
    if (!screenGames.includes(game.name)) screenGames.push(game.name);
    try { localStorage.setItem(SCREEN_GAMES_KEY, JSON.stringify(screenGames)); } catch {}
    return void switchGameToScreen(game);
  }
  dialog({
    title: 'Sua transmissão congelou',
    text: 'O Windows parou de mandar a imagem da janela do jogo, e quem assiste está vendo uma imagem parada. '
      + 'Pare a transmissão e use o botão de compartilhar tela escolhendo a TELA INTEIRA, que funciona com esse jogo.',
    okLabel: 'OK',
  });
}
$('btn-see-own').onclick = () => { if (screenStream) addVideoTile(myId, screenStream, true); };

// A captura do Chrome quase não entrega quadros com a tela parada, e quem acabou de entrar ficava sem
// imagem. Os quadros novos passam direto; o último só é repetido quando a tela fica parada (até minFps).
// Antes ele repetia quadros até fechar 60 fps: o codificador trabalhava ~25% a mais à toa e o WebRTC,
// achando que faltava processador, derrubava a transmissão para 960x540 a 12 fps durante o jogo.
// O relógio fica num worker porque o setInterval da página cai para 1 por segundo com a aba escondida.
let screenSteady = null;
function steadyFrameRate(source, minFps) {
  if (!window.MediaStreamTrackProcessor || !window.MediaStreamTrackGenerator) return null;
  let reader = new MediaStreamTrackProcessor({ track: source }).readable.getReader();
  const generator = new MediaStreamTrackGenerator({ kind: 'video' });
  const writer = generator.writable.getWriter();
  const steady = { track: generator, source, newFps: 0, skippedFps: 0, lastFrameAt: performance.now() };
  let skipped = 0;
  let last = null;
  let lastSent = 0;
  let stopped = false;
  const send = () => {
    // encoder atrasado: pula este quadro em vez de empilhar e aumentar o atraso
    if (!last || stopped) return;
    if (writer.desiredSize <= 0) return void skipped++;
    lastSent = performance.now();
    writer.write(new VideoFrame(last, { timestamp: Math.round(lastSent * 1000) })).catch(() => {});
  };

  const pump = async (from) => {
    let count = 0;
    let since = performance.now();
    for (;;) {
      const { value, done } = await from.read().catch(() => ({ done: true }));
      if (done || stopped || from !== reader) { value?.close(); break; }
      last?.close();
      last = value;
      steady.lastFrameAt = performance.now();
      send();
      count++;
      const now = performance.now();
      if (now - since >= 1000) {
        steady.newFps = (count * 1000) / (now - since);
        steady.skippedFps = (skipped * 1000) / (now - since);
        count = 0;
        skipped = 0;
        since = now;
      }
    }
  };
  pump(reader);

  // troca a captura sem mexer na trilha enviada: quem assiste nem percebe a troca
  steady.replaceSource = (track) => {
    if (stopped) return track.stop();
    const old = source;
    reader.cancel().catch(() => {});
    source = steady.source = track;
    reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    steady.lastFrameAt = performance.now();
    pump(reader);
    old.stop();
  };

  const clock = new Worker(URL.createObjectURL(new Blob(
    [`setInterval(() => postMessage(0), ${1000 / minFps});`], { type: 'text/javascript' })));
  clock.onmessage = () => {
    // sem quadro novo nenhum, o contador acima não roda e o 📊 ficava mostrando o último número
    if (performance.now() - steady.lastFrameAt > 2000) steady.newFps = 0;
    if (performance.now() - lastSent >= 1000 / minFps) send();
  };

  steady.stop = () => {
    if (stopped) return;
    stopped = true;
    clock.terminate();
    source.stop();
    generator.stop();
    reader.cancel().catch(() => {});
    last?.close();
    last = null;
  };
  return steady;
}
$('btn-camera').onclick = () => (cameraStream ? stopCamera() : startCamera());

// App do Windows (1.5+): ao transmitir uma janela, o som vem só daquele programa, capturado pelo app e
// entregue aqui em pedaços; vira uma trilha de áudio comum para o WebRTC. Sem isso, o som do sistema
// inteiro ia junto (o vídeo aberto no navegador vazava na transmissão do jogo)
let screenAppAudio = null;
async function startAppAudioTrack() {
  const api = window.aziladoDesktop?.appAudio;
  if (!api || !(await api.active().catch(() => false))) return null;
  let ctx;
  let off;
  try {
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule('/app-audio-worklet.js');
    const node = new AudioWorkletNode(ctx, 'app-audio', { numberOfInputs: 0, outputChannelCount: [2] });
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    node.connect(dest);
    off = api.onData((bytes) => {
      const pcm = new Int16Array(bytes.byteLength >> 1);
      new Uint8Array(pcm.buffer).set(bytes.subarray(0, pcm.byteLength));
      node.port.postMessage(pcm.buffer, [pcm.buffer]);
    });
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const [track] = dest.stream.getAudioTracks();
    return {
      track,
      stop() {
        off?.();
        api.stop().catch(() => {});
        track.stop();
        ctx.close().catch(() => {});
      },
    };
  } catch (err) {
    console.warn('Som da janela indisponível:', err);
    off?.();
    api.stop().catch(() => {});
    ctx?.close().catch(() => {});
    return null;
  }
}

async function startShare() {
  if (startingVideo.screen) return;
  startingVideo.screen = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60, max: 60 }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      // áudio da aba/sistema, se o navegador permitir; restrictOwnAudio tira a voz dos outros
      // participantes do áudio capturado (senão eles se ouvem de volta). Os filtros de voz ficam
      // desligados: o cancelamento de eco e a supressão de ruído comiam a música e os efeitos do jogo
      audio: { restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (err) {
    console.warn('Compartilhamento cancelado:', err);
    return;
  } finally {
    startingVideo.screen = false;
  }
  // janela no app do Windows: o som chega à parte, só do programa transmitido
  const appAudio = stream.getAudioTracks().length ? null : await startAppAudioTrack();
  if (appAudio) stream.addTrack(appAudio.track);
  // saiu da sala enquanto escolhia a tela (ou ela foi aberta duas vezes)
  if (!currentVoice) {
    appAudio?.stop();
    return stream.getTracks().forEach((t) => t.stop());
  }
  screenAppAudio = appAudio;
  const [captured] = stream.getVideoTracks();
  captured.onended = () => stopShare();
  stream.getAudioTracks().forEach((t) => { t.contentHint = 'music'; });
  screenSteady = steadyFrameRate(captured, 5);
  screenStream = screenSteady ? new MediaStream([screenSteady.track, ...stream.getAudioTracks()]) : stream;
  const [video] = screenStream.getVideoTracks();
  // 'motion' mantém os 60 fps e baixa a nitidez se a internet apertar ('detail' fazia o contrário e travava)
  video.contentHint = 'motion';

  clearInterval(screenAdaptTimer);
  screenAdaptTimer = setInterval(() => {
    adaptScreenQuality();
    checkGameCaptureFrozen();
  }, 1000);
  frozenWarned = false;

  // ninguém recebe a tela até clicar para assistir (veja setWatching); nem eu, até pedir
  renderScreenInvites();
  $('btn-share').classList.add('on');
  $('btn-share').title = 'Parar de compartilhar';
  playSound('streamStart');
  sendMediaState();
}

// mesma transmissão, mas agora capturando o monitor onde está o jogo
async function switchGameToScreen(game) {
  const steady = screenSteady;
  let stream;
  try {
    await desktop.prepareShare(game.id, { screen: true });
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60, max: 60 }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      // pedir som faz o app religar o som só do jogo, que continua chegando pela mesma trilha
      audio: { restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (err) {
    console.warn('Não deu para trocar para a tela do jogo:', err);
    return;
  }
  // o app só manda som à parte; se vier som do sistema aqui, fica de fora para não duplicar
  stream.getAudioTracks().forEach((t) => t.stop());
  const [track] = stream.getVideoTracks();
  if (screenSteady !== steady || !track) return track?.stop();
  track.onended = () => stopShare();
  sharingGameWindow = null;
  steady.replaceSource(track);
}

function stopShare(notify = true) {
  if (!screenStream) return;
  sharingGameWindow = null;
  screenStream.getTracks().forEach((t) => t.stop());
  screenAppAudio?.stop();
  screenAppAudio = null;
  screenSteady?.stop();
  screenSteady = null;
  clearInterval(screenAdaptTimer);
  screenAdaptTimer = null;
  removeStreamFromPeers('screen');
  for (const peer of peers.values()) peer.watching = false;
  screenStream = null;
  pruneLocalTiles();
  renderScreenInvites();
  $('btn-share').classList.remove('on');
  $('btn-share').title = 'Compartilhar tela';
  renderGameCard();
  if (notify) {
    playSound('streamStop');
    sendMediaState();
  }
}

async function startCamera() {
  if (startingVideo.camera) return;
  startingVideo.camera = true;
  $('btn-camera').classList.add('on');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    });
  } catch (err) {
    console.warn('Câmera indisponível:', err);
    $('btn-camera').classList.remove('on');
    alertBox('Não foi possível acessar a câmera. Veja se ela está conectada e se outro programa não está usando.');
    return;
  } finally {
    startingVideo.camera = false;
  }
  // saiu da sala enquanto a câmera abria
  if (!currentVoice) {
    $('btn-camera').classList.remove('on');
    return stream.getTracks().forEach((t) => t.stop());
  }
  cameraStream = stream;
  const [video] = cameraStream.getVideoTracks();
  video.contentHint = 'motion';
  video.onended = () => stopCamera();

  for (const peer of peers.values()) addStreamToPeer(peer, cameraStream, 'camera');
  addVideoTile(myId, cameraStream, true);
  $('btn-camera').classList.add('on');
  $('btn-camera').title = 'Desligar câmera';
  playSound('cameraOn');
  sendMediaState();
}

function stopCamera(notify = true) {
  if (!cameraStream) return;
  cameraStream.getTracks().forEach((t) => t.stop());
  removeStreamFromPeers('camera');
  cameraStream = null;
  pruneLocalTiles();
  $('btn-camera').classList.remove('on');
  $('btn-camera').title = 'Ligar câmera';
  if (notify) {
    playSound('cameraOff');
    sendMediaState();
  }
}

function tileLabel(peerId, streamId) {
  if (peerId === myId) return streamId === cameraStream?.id ? 'Sua câmera' : 'Sua tela';
  const u = voiceUser(peerId);
  return (u?.cameraId === streamId ? 'Câmera de ' : 'Tela de ') + nameOf(peerId);
}

// track: a faixa que acabou de chegar. Uma tela refeita (pedida de novo) chega no MESMO stream da faixa velha,
// congelada, e o <video> continuava tocando a velha: o cartão ficava em "Carregando vídeo…" com a imagem chegando
function addVideoTile(peerId, stream, isLocal = false, track = null) {
  const key = peerId + ':' + stream.id;
  let tile = document.querySelector(`#stage .tile[data-key="${CSS.escape(key)}"]`);
  if (!tile) {
    tile = document.createElement('div');
    tile.className = 'tile';
    tile.dataset.key = key;
    tile.dataset.peer = peerId;
    tile.dataset.stream = stream.id;
    tile.dataset.born = Date.now();
    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true; // o áudio vem pelos elementos <audio>
    // a própria câmera aparece espelhada, como num espelho
    if (isLocal && stream === cameraStream) video.classList.add('mirror');
    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = tileLabel(peerId, stream.id);
    const fs = document.createElement('button');
    fs.className = 'fs';
    fs.textContent = '⛶ Tela cheia';
    fs.onclick = (e) => {
      e?.stopPropagation();
      document.fullscreenElement ? document.exitFullscreen() : tile.requestFullscreen();
    };
    const loading = document.createElement('div');
    loading.className = 'loading';
    loading.textContent = 'Carregando vídeo…';
    // o primeiro quadro pode demorar: a conexão leva alguns segundos e uma tela parada só manda
    // imagem nova quando algo muda nela
    video.addEventListener('resize', () => loading.remove(), { once: true });
    // janela flutuante separada do app, que dá para arrastar para outro monitor
    const pip = document.createElement('button');
    pip.className = 'fs pip';
    pip.textContent = '⧉ Separar';
    pip.title = 'Abrir numa janela separada';
    // navegador e app 1.2+: janela normal (com minimizar/maximizar); app antigo bloqueia janelas e fica com a flutuante
    const canWindow = !window.aziladoDesktop || window.aziladoDesktop.canPopout;
    pip.classList.toggle('hidden', !canWindow && !document.pictureInPictureEnabled);
    pip.onclick = (e) => {
      e.stopPropagation();
      if (tile.popout && !tile.popout.closed) return tile.popout.close();
      if (document.pictureInPictureElement === video) return document.exitPictureInPicture();
      if (canWindow && popOutVideo(tile, video)) return;
      video.requestPictureInPicture().catch(() => alertBox('Não foi possível abrir a janela separada.'));
    };
    video.addEventListener('enterpictureinpicture', () => tile.classList.add('in-pip'));
    video.addEventListener('leavepictureinpicture', () => tile.classList.remove('in-pip'));
    const statsBtn = document.createElement('button');
    statsBtn.className = 'fs stats-btn';
    statsBtn.textContent = '📊';
    statsBtn.title = 'Estatísticas da transmissão (fps, resolução, codec)';
    statsBtn.onclick = (e) => {
      e.stopPropagation();
      toggleStreamStats(tile);
    };
    tile.append(video, loading, label, fs, pip, statsBtn);
    if (isLocal && stream === screenStream) {
      const hide = document.createElement('button');
      hide.className = 'fs hide-self';
      hide.textContent = '✕ Parar de ver';
      hide.title = 'Fechar a prévia (a transmissão continua)';
      hide.onclick = (e) => {
        e.stopPropagation();
        hideOwnScreen(tile);
      };
      tile.append(hide);
    }
    tile.ondblclick = fs.onclick;
    // um clique deixa essa tela grande e as outras pequenas embaixo; outro clique volta ao normal
    tile.onclick = () => setFocusedTile(focusedTile === key ? null : key);
    $('stage').appendChild(tile);
  }
  tile.querySelector('video').srcObject = track ? new MediaStream([track]) : stream;
  if (!isLocal) ensureStreamControls(tile);
  renderScreenInvites();
}

// ---------- estatísticas da transmissão ----------
// mostra o que está chegando de verdade (fps, resolução, codec) e por que a qualidade caiu
function toggleStreamStats(tile) {
  if (tile.statsTimer) {
    clearInterval(tile.statsTimer);
    tile.statsTimer = null;
    tile.querySelector('.stream-stats')?.remove();
    return;
  }
  const box = document.createElement('pre');
  box.className = 'stream-stats';
  box.textContent = 'Medindo…';
  tile.appendChild(box);
  const prev = new Map();
  const tick = async () => {
    if (!tile.isConnected) return clearInterval(tile.statsTimer);
    try {
      box.textContent = await streamStatsText(tile, prev);
    } catch (err) {
      box.textContent = 'Sem dados: ' + err.message;
    }
  };
  tile.statsTimer = setInterval(tick, 1000);
  tick();
}

const LIMIT_REASON = { cpu: 'processador', bandwidth: 'internet', other: 'outro', none: 'nenhum' };

async function streamStatsText(tile, prev) {
  const video = tile.querySelector('video');
  const [track] = video.srcObject?.getVideoTracks() || [];
  if (!track) return 'Sem vídeo';
  const lines = [];
  const kbps = (id, bytes, ts) => {
    const p = prev.get(id);
    prev.set(id, { bytes, ts });
    return p ? Math.round(((bytes - p.bytes) * 8) / (ts - p.ts)) : 0;
  };
  // tempo médio de codificação no último segundo (o acumulado esconderia uma piora recente)
  const encodeMs = (s) => {
    const p = prev.get(s.id + ':enc');
    prev.set(s.id + ':enc', { t: s.totalEncodeTime || 0, n: s.framesEncoded || 0 });
    return p && s.framesEncoded > p.n ? Math.round(((s.totalEncodeTime - p.t) * 1000) / (s.framesEncoded - p.n)) : '?';
  };
  const codecOf = (report, s) => report.get(s.codecId)?.mimeType?.replace('video/', '') || '?';

  if (tile.dataset.peer !== myId) {
    const peer = peers.get(tile.dataset.peer);
    if (!peer) return 'Sem conexão';
    const report = await peer.pc.getStats(track);
    for (const s of report.values()) {
      if (s.type !== 'inbound-rtp' || s.kind !== 'video') continue;
      lines.push(
        `Recebendo: ${s.frameWidth || 0}x${s.frameHeight || 0} @ ${Math.round(s.framesPerSecond || 0)} fps`,
        `Codec: ${codecOf(report, s)} (${s.decoderImplementation || '?'})`,
        `Taxa: ${(kbps(s.id, s.bytesReceived, s.timestamp) / 1000).toFixed(1)} Mbps`,
        `Quadros perdidos: ${s.framesDropped || 0} · pacotes perdidos: ${s.packetsLost || 0}`,
        `Atraso (jitter): ${Math.round((s.jitter || 0) * 1000)} ms`,
      );
    }
    for (const s of report.values()) {
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') {
        lines.push(`Ping: ${Math.round((s.currentRoundTripTime || 0) * 1000)} ms`);
      }
    }
    // só quem transmite sabe por que a qualidade caiu; pede a cada segundo e mostra a última resposta
    socket.emit('signal', { to: tile.dataset.peer, data: { statsReq: true } });
    const st = peer.senderStats;
    if (st && Date.now() - st.at < 3000) {
      lines.push(
        '',
        'Do lado de quem transmite:',
        `Captura: ${st.capture}${st.newFps != null ? ` · quadros novos: ${st.newFps} fps` : ''}`,
        `Enviando: ${st.sent} fps`,
        `Codec: ${st.encoder || '?'}${st.gpu ? ', placa de vídeo' : ''}`,
        `Limitado por: ${LIMIT_REASON[st.limit] || st.limit || '?'}`,
        `Modo: ${st.pref === 'maintain-resolution' ? 'resolução fixa (versão nova)' : st.pref || 'versão antiga do app'}`,
      );
    } else if (!st && Date.now() - (peer.statsAskedSince ??= Date.now()) > 3000) {
      lines.push('', 'Quem transmite está com uma versão antiga (sem dados do lado dele)');
    }
    return lines.join('\n') || 'Aguardando dados…';
  }

  // minha tela: o que a captura entrega e o que está saindo para cada pessoa
  const kind = video.srcObject === cameraStream ? 'camera' : 'screen';
  const steady = kind === 'screen' ? screenSteady : null;
  const set = (steady?.source || track).getSettings();
  lines.push(`Captura: ${set.width}x${set.height} @ ${Math.round(set.frameRate || 0)} fps`);
  if (steady) {
    lines.push(`Quadros novos da tela: ${Math.round(steady.newFps)} fps (com a tela parada, repete o último)`);
    lines.push(`Descartados pelo app (codificador ocupado): ${Math.round(steady.skippedFps)} fps`);
  }
  for (const [peerId, peer] of peers) {
    const sender = peer.senders[kind].find((s) => s.track?.kind === 'video');
    if (!sender) continue;
    const report = await sender.getStats();
    for (const s of report.values()) {
      if (s.type !== 'outbound-rtp') continue;
      const reason = LIMIT_REASON[s.qualityLimitationReason] || s.qualityLimitationReason || '?';
      lines.push(
        '',
        `Para ${nameOf(peerId)}: ${s.frameWidth || 0}x${s.frameHeight || 0} @ ${Math.round(s.framesPerSecond || 0)} fps`
          + (kind === 'screen' ? ` (pediu ${peer.quality || DEFAULT_WATCH_QUALITY})` : ''),
        `Codec: ${codecOf(report, s)} (${s.encoderImplementation || '?'}${s.powerEfficientEncoder ? ', placa de vídeo' : ''})`,
        `Taxa: ${(kbps(s.id, s.bytesSent, s.timestamp) / 1000).toFixed(2)} Mbps · alvo ${((s.targetBitrate || 0) / 1e6).toFixed(2)} Mbps`,
        `Codificação: ${encodeMs(s)} ms por quadro · escala ${SCREEN_SCALES[peer.screenAdapt?.step || 0]}x`
          + (peer.screenAdapt?.resets ? ` · reiniciado ${peer.screenAdapt.resets}x` : ''),
        `Limitado por: ${reason}`,
      );
      // o que o outro lado relata de volta: perda e atraso na rede dele
      const remote = [...report.values()].find((r) => r.type === 'remote-inbound-rtp' && r.localId === s.id);
      if (remote) {
        lines.push(`Perda no caminho: ${Math.round((remote.fractionLost || 0) * 100)}% · jitter ${Math.round((remote.jitter || 0) * 1000)} ms`);
      }
    }
    // banda que o navegador estima ter até essa pessoa e como a conexão foi feita
    const pair = [...report.values()].find((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
    if (pair) {
      const via = report.get(pair.remoteCandidateId)?.candidateType;
      const viaName = via === 'relay' ? 'retransmitida' : via === 'host' ? 'rede local' : 'direta';
      lines.push(
        `Banda estimada: ${((pair.availableOutgoingBitrate || 0) / 1e6).toFixed(2)} Mbps`,
        `Ping: ${Math.round((pair.currentRoundTripTime || 0) * 1000)} ms · conexão ${viaName}`,
      );
    }
  }
  if (lines.length === 1) lines.push('Ninguém está assistindo ainda');
  return lines.join('\n');
}

// o que a minha tela está enviando para essa pessoa, para aparecer nas estatísticas de quem assiste
async function screenSenderStats(peer) {
  const sender = peer.senders.screen.find((s) => s.track?.kind === 'video');
  if (!sender || !screenStream) return null;
  const report = await sender.getStats();
  const out = [...report.values()].find((s) => s.type === 'outbound-rtp');
  if (!out) return null;
  const set = (screenSteady?.source || sender.track).getSettings();
  return {
    capture: `${set.width}x${set.height} @ ${Math.round(set.frameRate || 0)}`,
    newFps: screenSteady ? Math.round(screenSteady.newFps) : null,
    sent: `${out.frameWidth || 0}x${out.frameHeight || 0} @ ${Math.round(out.framesPerSecond || 0)}`,
    encoder: out.encoderImplementation,
    gpu: !!out.powerEfficientEncoder,
    limit: out.qualityLimitationReason,
    pref: sender.getParameters().degradationPreference,
  };
}

// o vídeo pode chegar antes de sabermos que é a tela da pessoa, então isso é conferido de novo
// a cada atualização da sala
function ensureStreamControls(tile) {
  const u = voiceUser(tile.dataset.peer);
  if (u?.screenId !== tile.dataset.stream || tile.querySelector('.stream-controls')) return;
  tile.appendChild(streamControls(tile.dataset.peer, u.userId));
}

// volume e "Parar de assistir" na tela de outra pessoa
function streamControls(peerId, userId) {
  const bar = document.createElement('div');
  bar.className = 'stream-controls';
  bar.onclick = bar.ondblclick = (e) => e.stopPropagation();
  const vol = document.createElement('label');
  vol.className = 'stream-volume';
  vol.title = 'Volume da transmissão';
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = 0;
  slider.max = 200;
  slider.value = streamVolumes[userId] ?? 100;
  const value = document.createElement('span');
  value.textContent = slider.value + '%';
  slider.oninput = () => {
    value.textContent = slider.value + '%';
    setStreamVolume(userId, Number(slider.value));
  };
  vol.append('🔊', slider, value);
  const stop = document.createElement('button');
  stop.className = 'stream-stop';
  stop.textContent = 'Parar de assistir';
  stop.onclick = () => stopWatching(peerId);
  const quality = document.createElement('button');
  quality.className = 'stream-stop quality-btn';
  quality.textContent = qualityLabel();
  quality.title = 'Qualidade em que você assiste (muda na hora)';
  quality.onclick = showQualityMenu;
  bar.append(vol, quality, stop);
  return bar;
}

// tira qualquer vídeo meu que não seja a tela/câmera atual, e desliga o que tiver ficado aberto
function pruneLocalTiles() {
  const current = [screenStream?.id, cameraStream?.id];
  document.querySelectorAll('#stage .tile').forEach((t) => {
    if (t.dataset.peer !== myId || t.classList.contains('invite') || current.includes(t.dataset.stream)) return;
    t.querySelector('video').srcObject?.getTracks().forEach((track) => track.stop());
    t.remove();
  });
  updateStage();
}

function updateStage() {
  const visible = [...$('stage').children].some((t) => !t.classList.contains('popped-out'));
  $('stage').classList.toggle('hidden', !visible);
  // o chat só some enquanto tem vídeo; sem vídeo ele sempre aparece
  $('btn-toggle-chat').classList.toggle('hidden', !visible);
  document.querySelector('.main').classList.toggle('chat-hidden', visible && chatHidden);
  $('btn-toggle-chat').textContent = chatHidden ? 'Mostrar chat' : 'Esconder chat';
  layoutStage();
}

// ---------- palco: tamanho das telas ----------
const CHAT_HIDDEN_KEY = 'azilado-chat-escondido';
let chatHidden = false;
try { chatHidden = localStorage.getItem(CHAT_HIDDEN_KEY) === '1'; } catch {}
let focusedTile = null; // data-key da tela em destaque

$('btn-toggle-chat').onclick = () => {
  chatHidden = !chatHidden;
  try { localStorage.setItem(CHAT_HIDDEN_KEY, chatHidden ? '1' : '0'); } catch {}
  updateStage();
  if (!chatHidden) $('messages').scrollTop = $('messages').scrollHeight;
};

function setFocusedTile(key) {
  focusedTile = key;
  layoutStage();
}

// escolhe quantas colunas deixam as telas (16:9) o maior possível no espaço do palco
function layoutStage() {
  const stage = $('stage');
  // tela aberta numa janela separada sai do grid (e volta quando a janela fecha): as outras
  // tiles, como as webcams, ocupam o espaço dela
  const shown = [...stage.children].filter((t) => !t.classList.contains('popped-out'));
  // o aviso da minha própria transmissão não disputa espaço nem cobre vídeo: com outra coisa no palco
  // ele sai dali e vira um botão na barra de cima. Sozinho ele usa o palco, que senão ficaria vazio
  const others = shown.filter((t) => !t.classList.contains('self-invite'));
  const selfInvite = shown.find((t) => t.classList.contains('self-invite'));
  selfInvite?.classList.toggle('in-header', others.length > 0);
  $('btn-see-own').classList.toggle('hidden', !selfInvite || !others.length);
  const tiles = others.length ? others : shown;
  if (!tiles.some((t) => t.dataset.key === focusedTile)) focusedTile = null;
  const focus = tiles.length > 1 && focusedTile;
  stage.classList.toggle('has-focus', !!focus);
  tiles.forEach((t) => t.classList.toggle('focused', !!focus && t.dataset.key === focusedTile));
  fitStageHeight(tiles);
  if (focus) return stage.style.setProperty('--others', tiles.length - 1);
  const n = tiles.length;
  if (!n) return;
  const gap = 8;
  const W = stage.clientWidth - 2 * gap, H = stage.clientHeight - 2 * gap;
  let best = 1, bestWidth = 0;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const w = (W - gap * (cols - 1)) / cols, h = (H - gap * (rows - 1)) / rows;
    const width = Math.min(w, (h * 16) / 9);
    if (width > bestWidth) { bestWidth = width; best = cols; }
  }
  stage.style.setProperty('--cols', best);
  stage.style.setProperty('--rows', Math.ceil(n / best));
}

// com uma tela só, o palco fica da altura do vídeo e a sobra vai para o chat, em vez de virar barra
// preta (em monitor em pé os 55% do palco davam muito mais altura do que o vídeo usa). Com várias
// telas, ou com o chat escondido, vale o tamanho do CSS
function fitStageHeight(tiles) {
  const stage = $('stage');
  const main = document.querySelector('.main');
  if (tiles.length !== 1 || main.classList.contains('chat-hidden')) { stage.style.flexBasis = ''; return; }
  const video = tiles[0].querySelector('video');
  const ratio = video?.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
  const padding = 16; // 8 px em cada lado (.stage)
  const fit = (stage.clientWidth - padding) / ratio + padding;
  const max = main.clientHeight * 0.55;
  stage.style.flexBasis = `${Math.round(Math.min(max, Math.max(fit, 180)))}px`;
}

const stageObserver = new ResizeObserver(layoutStage);
stageObserver.observe($('stage'));
stageObserver.observe(document.querySelector('.main')); // o palco com altura fixa não percebe a janela mudar de altura
// "resize" de vídeo não sobe na árvore, mas passa pelo pai na captura: a transmissão mudou de formato
$('stage').addEventListener('resize', layoutStage, true);

// ---------- jogo detectado (só no app do Windows) ----------
// O app do Windows vê quais programas estão abertos; o navegador não. Como no Discord, quando
// tem um jogo aberto aparece um cartão para transmitir a janela dele direto.
const desktop = window.aziladoDesktop;
const IGNORED_GAMES_KEY = 'azilado-nao-jogos';
let detectedGame = null;
let gameTimer = null;
let ignoredGames = [];
try { ignoredGames = JSON.parse(localStorage.getItem(IGNORED_GAMES_KEY)) || []; } catch {}

// o nome vem do título da janela, e tem jogo que põe lixo nele ("AION2.exe - 0xFA000002").
// Tira o código hexadecimal e o ".exe" e troca pelo nome conhecido quando tiver.
const GAME_NAMES = { aion2: 'Aion 2', aion: 'Aion', poe2: 'Path of Exile 2', pathofexile2: 'Path of Exile 2', pathofexile: 'Path of Exile' };
function gameDisplayName(title) {
  const name = String(title || '')
    .replace(/\s*[-–—:]\s*0x[0-9a-f]+\s*$/i, '')
    .replace(/\.exe$/i, '')
    .trim();
  return GAME_NAMES[name.toLowerCase().replace(/[^a-z0-9]/g, '')] || name || String(title || '');
}

async function checkGame() {
  const found = await desktop.detectGame().catch(() => null);
  const game = found && { ...found, name: gameDisplayName(found.name) };
  detectedGame = game && !ignoredGames.includes(game.name) ? game : null;
  renderGameCard();
}

function renderGameCard() {
  const show = !!(detectedGame && currentVoice && !screenStream);
  $('game-card').classList.toggle('hidden', !show);
  if (!show) return;
  $('game-name').textContent = detectedGame.name;
  $('game-share-label').textContent = `Transmitir ${detectedGame.name}`;
  $('game-icon').classList.toggle('hidden', !detectedGame.icon);
  if (detectedGame.icon) $('game-icon').src = detectedGame.icon;
}

function startGameDetection() {
  if (!desktop || gameTimer) return;
  checkGame();
  gameTimer = setInterval(checkGame, 10000);
}

function stopGameDetection() {
  clearInterval(gameTimer);
  gameTimer = null;
  detectedGame = null;
  renderGameCard();
}

$('btn-share-game').onclick = async () => {
  if (!detectedGame) return;
  const game = detectedGame;
  // jogo cuja janela já congelou antes: vai direto pelo monitor dele
  const byScreen = !!desktop.gameScreen && screenGames.includes(game.name);
  await desktop.prepareShare(game.id, { screen: byScreen });
  await startShare();
  sharingGameWindow = screenStream && !byScreen ? game : null;
  renderGameCard();
};

$('btn-dismiss-game').onclick = () => {
  if (!detectedGame) return;
  ignoredGames.push(detectedGame.name);
  try { localStorage.setItem(IGNORED_GAMES_KEY, JSON.stringify(ignoredGames)); } catch {}
  detectedGame = null;
  renderGameCard();
};

// ---------- menu do botão direito ----------
// items: { label, action, danger, checked } | { label, header: true } | { separator: true }
//        | { slider: true, value, onInput }
function showMenu(e, items) {
  e.preventDefault();
  closeMenu();
  if (!items.length) return;
  const menu = document.createElement('div');
  menu.id = 'context-menu';
  menu.className = 'context-menu';
  for (const item of items) {
    if (item.separator) {
      menu.appendChild(Object.assign(document.createElement('div'), { className: 'menu-sep' }));
    } else if (item.header) {
      menu.appendChild(Object.assign(document.createElement('div'), { className: 'menu-header', textContent: item.label }));
    } else if (item.slider) {
      const wrap = document.createElement('div');
      wrap.className = 'menu-slider';
      const input = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: 200, value: item.value });
      const value = Object.assign(document.createElement('span'), { textContent: item.value + '%' });
      input.oninput = () => {
        value.textContent = input.value + '%';
        item.onInput(Number(input.value));
      };
      wrap.append(input, value);
      menu.appendChild(wrap);
    } else {
      const btn = document.createElement('button');
      btn.className = 'menu-item' + (item.danger ? ' danger' : '') + (item.checked ? ' checked' : '');
      btn.textContent = item.label;
      btn.onclick = () => {
        closeMenu();
        item.action();
      };
      menu.appendChild(btn);
    }
  }
  // em tela cheia só aparece o que está dentro do elemento em tela cheia (ex.: a qualidade na transmissão)
  // dentro da transmissão, o clique no menu não pode chegar nela (destacar a tela / sair da tela cheia)
  menu.onclick = menu.ondblclick = (ev) => ev.stopPropagation();
  (document.fullscreenElement || document.body).appendChild(menu);
  // mantém o menu dentro da tela
  const { innerWidth: w, innerHeight: h } = window;
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.min(e.clientX, w - rect.width - 8) + 'px';
  menu.style.top = Math.min(e.clientY, h - rect.height - 8) + 'px';
}

function closeMenu() {
  $('context-menu')?.remove();
}

document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#context-menu')) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  closeMenu();
  if (!e.defaultPrevented && !$('voice-settings').classList.contains('hidden')) closeVoiceSettings();
});
window.addEventListener('blur', closeMenu);

function showActionError(res) {
  if (res && !res.ok && res.error) alertBox(res.error);
}

// ---------- janela de texto/confirmação ----------
// substitui prompt()/confirm(), que não funcionam no app do Windows (Electron)
let dialogResolve = null;

function dialog({ title, text = '', value = null, okLabel = 'Salvar', danger = false, ask = false, readOnly = false }) {
  // ask: estilo de pergunta (ícone ?, tudo centralizado, Cancelar como botão cinza)
  $('dialog-form').classList.toggle('dialog-ask', ask);
  $('dialog-icon').classList.toggle('hidden', !ask);
  $('dialog-cancel').className = ask ? 'secondary' : 'link';
  $('dialog-title').textContent = title;
  $('dialog-text').textContent = text;
  $('dialog-text').classList.toggle('hidden', !text);
  $('dialog-input').classList.toggle('hidden', value === null);
  $('dialog-input').value = value ?? '';
  $('dialog-input').readOnly = readOnly; // valor só para copiar (ex.: senha gerada): digitar por cima não muda nada no servidor
  $('dialog-ok').textContent = okLabel;
  $('dialog-ok').classList.toggle('danger', danger);
  $('dialog-cancel').classList.toggle('hidden', okLabel === 'OK');
  $('dialog').classList.remove('hidden');
  (value === null ? $('dialog-ok') : $('dialog-input')).focus();
  if (value !== null) $('dialog-input').select();
  return new Promise((resolve) => (dialogResolve = resolve));
}

function closeDialog(result) {
  $('dialog').classList.add('hidden');
  dialogResolve?.(result);
  dialogResolve = null;
}

const alertBox = (text) => dialog({ title: 'Ops', text, okLabel: 'OK' });

$('dialog-form').addEventListener('submit', (e) => {
  e.preventDefault();
  closeDialog($('dialog-input').classList.contains('hidden') ? true : $('dialog-input').value.trim());
});
$('dialog-cancel').onclick = () => closeDialog(null);
$('dialog').addEventListener('mousedown', (e) => e.target === $('dialog') && closeDialog(null));
$('dialog').addEventListener('keydown', (e) => e.key === 'Escape' && closeDialog(null));

// ---------- gerenciar salas (admin e moderador) ----------
async function createChannel(type) {
  const name = await dialog({ title: type === 'text' ? 'Criar canal de texto' : 'Criar sala de voz', value: '', okLabel: 'Criar' });
  if (!name) return;
  socket.emit('create-channel', { type, name, serverId: currentServer }, (res) => {
    showActionError(res);
    if (res?.ok && type === 'text') joinText(res.id);
  });
}

async function renameChannel(ch) {
  const name = await dialog({ title: 'Renomear sala', value: ch.name });
  if (!name || name === ch.name) return;
  socket.emit('rename-channel', { id: ch.id, name }, showActionError);
}

async function deleteChannel(ch, type) {
  const ok = await dialog({
    title: 'Excluir sala',
    text: type === 'text'
      ? `Excluir #${ch.name}? Todas as mensagens dele serão apagadas.`
      : `Excluir a sala ${ch.name}? Quem estiver nela será desconectado.`,
    okLabel: 'Excluir',
    danger: true,
  });
  if (ok) socket.emit('delete-channel', { id: ch.id }, showActionError);
}

function channelMenu(e, ch, type) {
  if (!canManage() || ch.guide) return;
  const items = [{ label: 'Renomear', action: () => renameChannel(ch) }];
  if (!ch.afk) items.push({ separator: true }, { label: 'Excluir', danger: true, action: () => deleteChannel(ch, type) });
  showMenu(e, items);
}

$('add-text-channel').onclick = () => createChannel('text');
$('add-voice-channel').onclick = () => createChannel('voice');

// ---------- emojis ----------
const EMOJI_GROUPS = [
  ['Carinhas', '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 😮‍💨 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🥵 🥶 🥴 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 👿 💀 ☠️ 💩 🤡 👹 👺 👻 👽 🤖'],
  ['Gestos', '👍 👎 👌 🤌 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 🖖 👋 👏 🙌 👐 🤲 🙏 🤝 💪 🫡 🫠 🫶 👀 🧠'],
  ['Corações', '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💯 💢 💥 💫 💦 💨 🔥 ✨ ⭐ 🌟'],
  ['Jogos', '🎮 🕹️ 🎯 🎲 🏆 🥇 🥈 🥉 🏅 ⚔️ 🗡️ 🛡️ 🏹 💣 🔫 🧨 🪓 👑 💎 💰 🎧 🎤 🖥️ ⌨️ 🖱️ 📺 🍿 ⚽ 🏀 🏎️'],
  ['Comida', '🍕 🍔 🍟 🌭 🥪 🌮 🍗 🍖 🥩 🍝 🍜 🍣 🍩 🍪 🎂 🍰 🍫 🍬 🍦 🍉 🍓 🍌 ☕ 🍺 🍻 🥂 🍷 🥤 🧃'],
  ['Bichos', '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🦆 🦅 🦉 🐺 🐗 🐴 🦄 🐝 🐍 🐢 🐙 🦈 🐳'],
];

function buildEmojiPicker() {
  const picker = $('emoji-picker');
  for (const [title, list] of EMOJI_GROUPS) {
    const h = document.createElement('div');
    h.className = 'emoji-group';
    h.textContent = title;
    const grid = document.createElement('div');
    grid.className = 'emoji-grid';
    for (const emoji of list.split(' ')) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = emoji;
      b.onclick = () => insertEmoji(emoji);
      grid.appendChild(b);
    }
    picker.append(h, grid);
  }
}
buildEmojiPicker();

// coloca o emoji onde está o cursor, e deixa a janela aberta para escolher mais de um
function insertEmoji(emoji) {
  const input = $('msg-input');
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  if (input.value.length - (end - start) + emoji.length > input.maxLength) return;
  input.setRangeText(emoji, start, end, 'end');
  input.focus();
}

$('btn-emoji').onclick = () => $('emoji-picker').classList.toggle('hidden');
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#emoji-picker, #btn-emoji')) $('emoji-picker').classList.add('hidden');
});
document.addEventListener('keydown', (e) => e.key === 'Escape' && $('emoji-picker').classList.add('hidden'));
$('msg-form').addEventListener('submit', () => $('emoji-picker').classList.add('hidden'));

// ---------- mensagens privadas ----------
const DM_READ_KEY = 'azilado-dm-lidas';
let dmRead = {}; // userId -> quando li a conversa pela última vez
try { dmRead = JSON.parse(localStorage.getItem(DM_READ_KEY)) || {}; } catch {}

const isDmKey = (key) => typeof key === 'string' && key.startsWith('dm:');
const dmKeyWith = (userId) => `dm:${Math.min(myUserId, userId)}:${Math.max(myUserId, userId)}`;
function dmOther(key) {
  const [, a, b] = key.split(':').map(Number);
  return a === myUserId ? b : a;
}
const dmInfo = (userId) => dmConversations.find((c) => c.userId === userId) ?? (dmDraft?.userId === userId ? dmDraft : null);
const dmUnread = (c) => c.lastAuthor !== myUserId && c.lastTime > (dmRead[c.userId] || 0) && !(inDms && dmWith === c.userId);

function refreshDms() {
  socket.emit('dm-list', (list) => {
    dmConversations = list;
    if (dmDraft && list.some((c) => c.userId === dmDraft.userId)) dmDraft = null;
    renderDmList();
  });
}

function markDmRead(userId) {
  dmRead[userId] = Date.now();
  try { localStorage.setItem(DM_READ_KEY, JSON.stringify(dmRead)); } catch {}
  renderDmList();
}

function renderDmList() {
  const ul = $('dm-list');
  ul.innerHTML = '';
  const list = dmDraft && !dmConversations.some((c) => c.userId === dmDraft.userId) ? [dmDraft, ...dmConversations] : dmConversations;
  for (const c of list) {
    const li = document.createElement('li');
    li.className = 'channel dm-item' + (inDms && c.userId === dmWith ? ' active' : '');
    li.appendChild(avatar(c.name, c.color, '', c.avatar));
    const name = document.createElement('span');
    name.className = 'dm-name';
    name.textContent = shownName(c.userId, c.name);
    li.appendChild(name);
    if (dmUnread(c)) li.appendChild(Object.assign(document.createElement('span'), { className: 'dm-dot' }));
    li.onclick = () => openDm(c.userId);
    ul.appendChild(li);
  }
  if (!list.length) {
    const empty = document.createElement('li');
    empty.className = 'dm-empty';
    empty.textContent = 'Nenhuma conversa ainda. Clique com o botão direito em alguém e escolha "Enviar mensagem".';
    ul.appendChild(empty);
  }
  const unread = dmConversations.filter(dmUnread).length;
  $('dm-badge').textContent = unread;
  $('dm-badge').classList.toggle('hidden', !unread);
}

function openDm(userId, info) {
  if (userId === myUserId) return;
  if (info && !dmConversations.some((c) => c.userId === userId)) dmDraft = { ...info, userId, lastTime: 0 };
  inDms = true;
  dmWith = userId;
  currentText = dmKeyWith(userId);
  resetChatUi();
  socket.emit('join-dm', userId);
  markDmRead(userId);
  showDms();
}

function showDms() {
  renderServers();
  $('server-channels').classList.add('hidden');
  $('dm-section').classList.remove('hidden');
  $('server-name').textContent = 'Mensagens diretas';
  document.body.classList.remove('can-manage');
  document.querySelector('.main-header .hash').textContent = '@';
  const c = dmWith && dmInfo(dmWith);
  const name = c ? shownName(c.userId, c.name) : '';
  $('channel-title').textContent = name;
  $('msg-input').placeholder = `Conversar com @${name}`;
  $('msg-form').classList.toggle('hidden', !c);
  renderMemberLists();
  renderDmList();
  if (!c) {
    $('messages').innerHTML = '<div class="empty">Escolha uma conversa ao lado, ou clique com o botão direito em alguém e escolha "Enviar mensagem".</div>';
  }
}

$('dm-home').onclick = () => {
  if (inDms) return;
  const target = dmInfo(dmWith) ? dmWith : dmConversations[0]?.userId;
  if (target) return openDm(target);
  inDms = true;
  dmWith = null;
  showDms();
};

// ---------- ver imagem ampliada ----------
// abre por cima do chat, como no Discord, em vez de abrir uma aba do navegador
const lightbox = document.createElement('div');
lightbox.className = 'lightbox hidden';
lightbox.innerHTML = '<img alt="">';
document.body.appendChild(lightbox);

function openLightbox(url, isPhoto = false) {
  lightbox.querySelector('img').src = url;
  lightbox.querySelector('img').classList.toggle('photo', isPhoto); // foto de perfil pequena também fica grande
  lightbox.classList.remove('hidden');
}

// item "Ver foto do perfil" dos menus de pessoa; quem não tem foto não ganha o item
const photoMenuItem = (url) => (url ? [{ label: 'Ver foto do perfil', action: () => openLightbox(url, true) }] : []);

lightbox.querySelector('img').oncontextmenu = (e) => imageMenu(e, lightbox.querySelector('img').src);

// a área de transferência só aceita PNG, então redesenha a imagem (que pode ser jpg/webp/gif) num canvas
async function copyImage(url) {
  const blob = await (await fetch(url)).blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
}

function imageMenu(e, url) {
  const abs = new URL(url, location.href).href;
  showMenu(e, [
    { label: 'Copiar imagem', action: () => copyImage(abs).catch((err) => alert('Não deu para copiar a imagem: ' + err.message)) },
    { label: 'Copiar link da imagem', action: () => navigator.clipboard?.writeText(abs).catch(() => {}) },
    {
      label: 'Salvar imagem',
      action: () => {
        const a = Object.assign(document.createElement('a'), { href: abs, download: abs.split('/').pop().split('?')[0] || 'imagem' });
        a.click();
      },
    },
  ]);
}

const closeLightbox = () => lightbox.classList.add('hidden');
lightbox.onclick = closeLightbox;
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeLightbox());

// ---------- sons ----------
// Parecidos com os do Discord, mas gerados aqui mesmo (os arquivos do Discord são dele).
// Cada nota: [frequência em Hz, quando começa em s, duração em s]
const SOUNDS = {
  join: { type: 'sine', notes: [[587, 0, 0.14], [880, 0.1, 0.22]] },
  leave: { type: 'sine', notes: [[880, 0, 0.14], [587, 0.1, 0.22]] },
  disconnect: { type: 'sine', notes: [[784, 0, 0.1], [587, 0.08, 0.1], [440, 0.16, 0.25]] },
  mute: { type: 'triangle', notes: [[740, 0, 0.07], [494, 0.06, 0.12]] },
  unmute: { type: 'triangle', notes: [[494, 0, 0.07], [740, 0.06, 0.12]] },
  deafen: { type: 'triangle', notes: [[587, 0, 0.08], [440, 0.07, 0.08], [294, 0.14, 0.16]] },
  undeafen: { type: 'triangle', notes: [[294, 0, 0.08], [440, 0.07, 0.08], [587, 0.14, 0.16]] },
  streamStart: { type: 'sine', notes: [[523, 0, 0.1], [659, 0.08, 0.1], [784, 0.16, 0.1], [1047, 0.24, 0.3]] },
  streamStop: { type: 'sine', notes: [[1047, 0, 0.1], [784, 0.08, 0.1], [523, 0.16, 0.3]] },
  cameraOn: { type: 'sine', notes: [[659, 0, 0.08], [988, 0.07, 0.18]] },
  cameraOff: { type: 'sine', notes: [[988, 0, 0.08], [659, 0.07, 0.18]] },
  message: { type: 'sine', notes: [[1175, 0, 0.08], [1568, 0.06, 0.25]] },
};
let sfxCtx = null;

function playSound(name) {
  const sound = SOUNDS[name];
  if (!settings.sounds || !sound) return;
  try {
    if (!sfxCtx) {
      sfxCtx = new AudioContext();
      sfxCtx.setSinkId?.(settings.speakerId).catch(() => {});
    }
    sfxCtx.resume();
    const t0 = sfxCtx.currentTime + 0.02;
    const volume = 0.15 * (settings.speakerVolume / 100);
    for (const [freq, start, dur] of sound.notes) {
      const osc = new OscillatorNode(sfxCtx, { type: sound.type, frequency: freq });
      const gain = new GainNode(sfxCtx, { gain: 0 });
      gain.gain.setValueAtTime(0, t0 + start);
      gain.gain.linearRampToValueAtTime(volume, t0 + start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + start + dur);
      osc.connect(gain).connect(sfxCtx.destination);
      osc.start(t0 + start);
      osc.stop(t0 + start + dur + 0.05);
    }
  } catch {}
}

// compara a minha sala com a última atualização: quem entrou, saiu, ligou a câmera ou começou a transmitir
let lastVoiceSnapshot = null; // { channel, users: Map(socketId -> usuário) }

function voiceSounds(state) {
  const now = currentVoice ? new Map((state[currentVoice] || []).map((u) => [u.id, u])) : null;
  const prev = lastVoiceSnapshot;
  lastVoiceSnapshot = now && { channel: currentVoice, users: now };
  // acabei de entrar ou trocar de sala: o meu próprio som já tocou
  if (!now || !prev || prev.channel !== currentVoice) return;
  for (const [id, u] of now) {
    if (id === myId) continue;
    const before = prev.users.get(id);
    if (!before) {
      playSound('join');
      continue;
    }
    if (!before.screenId && u.screenId) playSound('streamStart');
    else if (before.screenId && !u.screenId) playSound('streamStop');
    if (!before.cameraId && u.cameraId) playSound('cameraOn');
    else if (before.cameraId && !u.cameraId) playSound('cameraOff');
  }
  for (const id of prev.users.keys()) if (id !== myId && !now.has(id)) playSound('leave');
}

// ---------- janela separada para uma transmissão ----------
function popOutVideo(tile, video) {
  const w = window.open('', 'azilado-' + tile.dataset.key.replace(/\W/g, ''), 'popup,width=1280,height=720');
  if (!w) return false;
  const doc = w.document;
  doc.title = tile.querySelector('.label').textContent + ' - Squadz';
  doc.body.replaceChildren();
  doc.body.style.cssText = 'margin:0;background:#000;overflow:hidden';
  const v = doc.createElement('video');
  v.autoplay = true;
  v.muted = true; // o som continua saindo pela janela principal
  v.playsInline = true;
  v.style.cssText = 'width:100vw;height:100vh;object-fit:contain;display:block';
  if (video.classList.contains('mirror')) v.style.transform = 'scaleX(-1)';
  v.srcObject = video.srcObject;
  v.title = 'Clique duas vezes para tela cheia';
  v.ondblclick = () => (doc.fullscreenElement ? doc.exitFullscreen() : doc.documentElement.requestFullscreen());
  doc.body.appendChild(v);
  v.play().catch(() => {});
  tile.popout = w;
  tile.classList.add('in-pip', 'popped-out');
  updateStage(); // tira a tile do grid: sobram só as webcams
  w.addEventListener('pagehide', () => {
    tile.classList.remove('in-pip', 'popped-out');
    tile.popout = null;
    updateStage(); // a janela fechou: a tela volta pro grid junto com as webcams
  });
  return true;
}

// a transmissão acabou ou parei de assistir: fecha a janela separada dela
new MutationObserver((changes) => {
  for (const c of changes) for (const node of c.removedNodes) node.popout?.close();
}).observe($('stage'), { childList: true });
window.addEventListener('pagehide', () => document.querySelectorAll('#stage .tile').forEach((t) => t.popout?.close()));

// Link discreto pra copiar o endereço do site e mandar pro povo
const SITE_URL = 'https://www.squadzgg.com.br/';
$('copy-site-link').addEventListener('click', () => {
  const btn = $('copy-site-link');
  navigator.clipboard?.writeText(SITE_URL).then(() => {
    btn.textContent = '✓ link copiado';
    setTimeout(() => { btn.textContent = '🔗 copiar link do site'; }, 1500);
  }).catch(() => {});
});

// ---------- DJ Squadz: música da sala de voz ----------
// O servidor guarda a fila e em que ponto a música está; cada pessoa toca no próprio player do YouTube.
// O player é uma exigência do YouTube: tem que ficar visível, então fechar o painel também para de tocar.
const MUSIC_VOLUME_KEY = 'azilado-volume-music';
const MUSIC_MAX_DRIFT = 3; // segundos de diferença para a sala antes de corrigir
const MUSIC_BAD_VIDEO = [100, 101, 150]; // erros do player: vídeo não existe ou não pode tocar fora do YouTube
const MUSIC_COMMANDS = {
  tocar: 'play', play: 'play', p: 'play', pedir: 'play',
  pular: 'skip', skip: 'skip',
  pausar: 'pause', pause: 'pause',
  continuar: 'resume', resume: 'resume',
  parar: 'stop', stop: 'stop',
  fila: 'open', queue: 'open', musica: 'open', 'música': 'open',
};

let music = null; // último estado vindo do servidor: { channel, current, queue }
let musicReceivedAt = 0;
let musicClosed = false; // a pessoa fechou o painel: não toca para ela até abrir de novo
let musicOpened = false; // abriu pelo botão: o painel fica aberto mesmo sem nada tocando
let musicVolume = 40;
try { musicVolume = Number(localStorage.getItem(MUSIC_VOLUME_KEY) ?? 40); } catch {}

let musicFrame = null;
let musicSeq = null; // qual música está carregada no player
let musicLoadedAt = 0;
let musicReportedSeq = null; // o aviso de que a música acabou vai uma vez só
let musicLastSeek = 0;
let musicWasPaused = false;
let musicListenTimer = null;

function musicTarget() {
  const c = music.current;
  return c.paused ? c.position : c.position + (Date.now() - musicReceivedAt) / 1000;
}

function applyMusicVolume() {
  if (!musicFrame) return;
  // silêncio tem que ser "mute": o unMute do YouTube troca o volume 0 por um volume baixo, que ainda se ouve
  if (deafened || musicVolume === 0) return ytCommand(musicFrame, 'mute');
  ytCommand(musicFrame, 'setVolume', [musicVolume]);
  ytCommand(musicFrame, 'unMute');
}

function destroyMusicPlayer() {
  clearInterval(musicListenTimer);
  musicFrame = musicSeq = null;
  $('music-player').textContent = 'Nada tocando';
}

function createMusicPlayer(c) {
  const start = Math.floor(musicTarget());
  const frame = document.createElement('iframe');
  frame.title = 'Player de música';
  frame.src = `${YT_ORIGIN}/embed/${c.videoId}?autoplay=1&enablejsapi=1&start=${start}&origin=${encodeURIComponent(location.origin)}`;
  frame.allow = 'autoplay; encrypted-media';
  // o player só começa a mandar notícias depois de receber "listening", e demora a ficar pronto depois de carregar
  frame.onload = () => {
    let tries = 0;
    clearInterval(musicListenTimer);
    musicListenTimer = setInterval(() => {
      if (musicFrame !== frame || ++tries > 40) return clearInterval(musicListenTimer);
      frame.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), YT_ORIGIN);
    }, 500);
  };
  musicFrame = frame;
  $('music-player').replaceChildren(frame);
}

// faz o player obedecer ao estado da sala
function syncMusicPlayer() {
  const c = music?.current;
  if (!c || musicClosed || !currentVoice) {
    musicWasPaused = false;
    return destroyMusicPlayer();
  }
  if (!musicFrame) createMusicPlayer(c);
  else if (musicSeq !== c.seq) ytCommand(musicFrame, 'loadVideoById', [c.videoId, musicTarget()]);
  else if (c.paused && !musicWasPaused) ytCommand(musicFrame, 'pauseVideo');
  else if (!c.paused && musicWasPaused) {
    ytCommand(musicFrame, 'seekTo', [musicTarget(), true]);
    ytCommand(musicFrame, 'playVideo');
  }
  if (musicSeq !== c.seq) {
    musicSeq = c.seq;
    musicLoadedAt = Date.now();
    musicLastSeek = Date.now();
  }
  musicWasPaused = c.paused;
}

function reportMusicEnded(failed) {
  const seq = music?.current?.seq;
  if (!seq || musicReportedSeq === seq) return;
  musicReportedSeq = seq;
  socket.emit('music-ended', { seq, failed });
}

window.addEventListener('message', (e) => {
  if (e.origin !== YT_ORIGIN || !musicFrame || e.source !== musicFrame.contentWindow) return;
  let data;
  try { data = JSON.parse(e.data); } catch { return; }
  clearInterval(musicListenTimer); // respondeu: já está ouvindo
  if (data.event === 'onReady' || data.event === 'initialDelivery') applyMusicVolume();
  if (data.event === 'onError') {
    if (MUSIC_BAD_VIDEO.includes(data.info)) reportMusicEnded(true);
    return;
  }
  const c = music?.current;
  const info = data.info;
  if (!c || !info || typeof info !== 'object') return;
  // o aviso do fim da música anterior pode chegar logo depois de carregar a próxima
  if (Date.now() - musicLoadedAt < 2000) return;
  if (info.playerState === 0 && !c.paused) return reportMusicEnded(false);
  if (info.playerState === 1 && c.paused) return ytCommand(musicFrame, 'pauseVideo');

  // Quem entrou depois, viu propaganda ou travou volta para o ponto da sala. Pausar no próprio player
  // é escolha da pessoa, e transmissão ao vivo (sem duração) não tem ponto certo.
  if (typeof info.currentTime !== 'number' || !(info.duration > 0) || c.paused) return;
  const target = musicTarget();
  if (target > info.duration + 5) return reportMusicEnded(false);
  if (info.playerState === 1 && Math.abs(info.currentTime - target) > MUSIC_MAX_DRIFT
      && target < info.duration && Date.now() - musicLastSeek > 5000) {
    musicLastSeek = Date.now();
    ytCommand(musicFrame, 'seekTo', [target, true]);
  }
});

function renderMusic() {
  const c = music?.current;
  const queue = music?.queue ?? [];
  const visible = !!currentVoice && !musicClosed && (musicOpened || !!c);
  $('music-panel').classList.toggle('hidden', !visible);
  $('btn-music').classList.toggle('on', visible);
  $('btn-music').title = c ? `Tocando: ${c.title}` : 'Música da sala';
  syncMusicPlayer();
  if (!visible) return;

  const now = $('music-now');
  now.replaceChildren();
  if (c) {
    const by = document.createElement('small');
    by.textContent = ` · pedida por ${c.by}`;
    now.append(c.title, by);
    now.title = c.title;
  } else {
    now.textContent = 'Nada tocando. Peça uma música!';
    now.title = '';
  }
  for (const id of ['music-pause', 'music-skip', 'music-stop']) $(id).disabled = !c;
  // parar limpa a fila de todo mundo: só admin do servidor da sala (o servidor também confere)
  $('music-stop').classList.toggle('hidden', servers.find((s) => s.id === serverOfChannel(currentVoice))?.role !== 'admin');
  $('music-pause').textContent = c?.paused ? '▶' : '⏸';
  $('music-pause').title = c?.paused ? 'Continuar para a sala' : 'Pausar para a sala';

  $('music-queue').replaceChildren(...queue.map((t, i) => {
    const li = document.createElement('li');
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = `${i + 1}. ${t.title}`;
    title.title = t.title;
    const by = document.createElement('small');
    by.textContent = t.by;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '✕';
    remove.title = 'Tirar da fila';
    remove.onclick = () => musicSend('music-remove', { qid: t.qid }, showMusicError);
    li.append(title, by, remove);
    return li;
  }));
  if (c && !queue.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'A fila está vazia.';
    $('music-queue').append(li);
  }
}

// a sala muda de música para todo mundo; quem saiu da sala fica sem
function clearMusic() {
  music = null;
  musicOpened = false;
  $('music-note').textContent = '';
  renderMusic();
}

socket.on('music-state', (state) => {
  if (state.channel !== currentVoice) return; // chegou depois de a pessoa sair da sala
  music = state;
  musicReceivedAt = Date.now();
  if (state.note) $('music-note').textContent = $('music-note').title = state.note;
  renderMusic();
});

function showMusicError(text) {
  $('music-error').classList.remove('music-heard');
  $('music-error').textContent = text;
}

// aviso neutro (não é erro): "Ouvindo...", "Ouvi: ..."
function showMusicStatus(text) {
  $('music-error').classList.add('music-heard');
  $('music-error').textContent = text;
}

function musicSend(event, payload, onError, onOk) {
  socket.emit(event, payload, (res) => {
    if (res?.ok) {
      showMusicError('');
      onOk?.();
    } else onError(res?.error || 'Não deu certo. Tente de novo.');
  });
}

function requestMusic(query, onError, onOk) {
  musicClosed = false; // quem pede quer ouvir
  renderMusic();
  musicSend('music-request', { query }, onError, onOk);
}

function openMusic() {
  musicClosed = false;
  musicOpened = true;
  renderMusic();
  $('music-input').focus();
}

// /tocar, /pular etc. digitados no chat. Devolve false se não for comando de música (vira mensagem normal).
function runMusicCommand(text) {
  const m = text.match(/^\/(\S+)\s*([\s\S]*)$/);
  const action = m && Object.hasOwn(MUSIC_COMMANDS, m[1].toLowerCase()) && MUSIC_COMMANDS[m[1].toLowerCase()];
  if (!action) return false;
  const onError = (error) => {
    showComposerError(error);
    if (!$('msg-input').value) $('msg-input').value = text; // barrado: não perde o que a pessoa escreveu
  };
  if (!currentVoice) {
    setTimeout(() => onError('Entre em uma sala de voz para usar a música'));
    return true;
  }
  const c = music?.current;
  if (action === 'open' || (action === 'play' && !m[2])) openMusic();
  else if (action === 'play') requestMusic(m[2], onError);
  else if (!c) setTimeout(() => onError('Não tem música tocando'));
  else if (action === 'skip') musicSend('music-skip', { seq: c.seq }, onError);
  else if (action === 'stop') musicSend('music-stop', {}, onError);
  else musicSend('music-pause', { paused: action === 'pause' }, onError);
  return true;
}

$('btn-music').onclick = () => {
  if ($('music-panel').classList.contains('hidden')) return openMusic();
  musicClosed = true;
  musicOpened = false;
  renderMusic();
};
$('music-close').onclick = $('btn-music').onclick;

// vídeo pequeno: o menor tamanho que o YouTube aceita. Esconder o player e continuar tocando viola a regra deles
const MUSIC_SMALL_KEY = 'azilado-video-pequeno';
function setMusicSmall(small) {
  $('music-panel').classList.toggle('compact', small);
  const label = small ? 'Aumentar o vídeo' : 'Diminuir o vídeo';
  $('music-compact').textContent = small ? '⤢' : '⤡';
  $('music-compact').title = label;
  $('music-compact').setAttribute('aria-label', label);
  try { localStorage.setItem(MUSIC_SMALL_KEY, small ? '1' : '0'); } catch {}
}
$('music-compact').onclick = () => setMusicSmall(!$('music-panel').classList.contains('compact'));
let musicSmall = false;
try { musicSmall = localStorage.getItem(MUSIC_SMALL_KEY) === '1'; } catch {}
setMusicSmall(musicSmall);

// só o nome e o som, para quem quer ouvir sem ver. É escolha de cada pessoa e contraria a regra do YouTube: ver CLAUDE.md
const MUSIC_HIDDEN_KEY = 'azilado-video-escondido';
const EYE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/><path d="M4 4l16 16"/></svg>';
function setMusicVideoHidden(hidden) {
  $('music-panel').classList.toggle('video-hidden', hidden);
  const label = hidden ? 'Mostrar o vídeo' : 'Esconder o vídeo (a música continua)';
  $('music-hide').innerHTML = hidden ? EYE_ICON : EYE_OFF_ICON;
  $('music-hide').title = label;
  $('music-hide').setAttribute('aria-label', label);
  try { localStorage.setItem(MUSIC_HIDDEN_KEY, hidden ? '1' : '0'); } catch {}
}
$('music-hide').onclick = () => setMusicVideoHidden(!$('music-panel').classList.contains('video-hidden'));
let musicVideoHidden = false;
try { musicVideoHidden = localStorage.getItem(MUSIC_HIDDEN_KEY) === '1'; } catch {}
setMusicVideoHidden(musicVideoHidden);
$('music-pause').onclick = () => musicSend('music-pause', { paused: !music?.current?.paused }, showMusicError);
$('music-skip').onclick = () => musicSend('music-skip', { seq: music?.current?.seq }, showMusicError);
$('music-stop').onclick = () => musicSend('music-stop', {}, showMusicError);
$('music-volume').value = musicVolume;
$('music-volume').oninput = (e) => {
  musicVolume = Number(e.target.value);
  try { localStorage.setItem(MUSIC_VOLUME_KEY, String(musicVolume)); } catch {}
  applyMusicVolume();
};
$('music-form').onsubmit = (e) => {
  e.preventDefault();
  const input = $('music-input');
  const query = input.value.trim();
  if (!query) return;
  const button = e.target.querySelector('button');
  button.disabled = true;
  const done = (error) => {
    button.disabled = false;
    if (error) showMusicError(error);
    else input.value = '';
  };
  requestMusic(query, done, () => done());
};

// ---------- pedir música falando ----------
// Grava até 7 s do microfone escolhido, converte para WAV 16 kHz (o formato que toda transcrição aceita) e manda
// para o servidor, que transcreve e pede como se fosse digitado. A sala continua ouvindo você enquanto grava.
const VOICE_REQUEST_MAX_MS = 7000;
let voiceRecorder = null;

function wavFrom(samples, rate) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at, s) => [...s].forEach((ch, i) => view.setUint8(at + i, ch.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  return view.buffer;
}

function setMicButton(state) {
  const button = $('music-mic');
  button.classList.toggle('recording', state === 'recording');
  button.disabled = state === 'sending';
  const label = state === 'recording' ? 'Parar e pedir' : 'Pedir falando';
  button.title = label;
  button.setAttribute('aria-label', label);
}
$('music-mic').innerHTML = ICONS.mic(16);

async function startVoiceRequest() {
  if (!currentVoice) return showMusicError('Entre em uma sala de voz para usar a música');
  // reaproveita o microfone da chamada: alguns microfones USB não abrem duas vezes ao mesmo tempo
  const track = micStream?.getAudioTracks().find((t) => t.readyState === 'live')?.clone();
  let stream;
  try {
    if (track) {
      track.enabled = true; // silenciado para a sala não impede pedir
      stream = new MediaStream([track]);
    } else stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
  } catch {
    return showMusicError('Não consegui abrir o microfone');
  }
  const chunks = [];
  const recorder = new MediaRecorder(stream);
  voiceRecorder = recorder;
  const timer = setTimeout(() => recorder.state === 'recording' && recorder.stop(), VOICE_REQUEST_MAX_MS);
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = async () => {
    clearTimeout(timer);
    stream.getTracks().forEach((t) => t.stop());
    voiceRecorder = null;
    setMicButton('sending');
    try {
      const decoded = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await new Blob(chunks).arrayBuffer());
      const samples = decoded.getChannelData(0);
      if (samples.length < 16000 * 0.4) throw new Error('curto');
      let peak = 0;
      for (const s of samples) peak = Math.max(peak, Math.abs(s));
      if (peak < 0.02) {
        setMicButton('idle');
        return showMusicError('Não ouvi nada. Confira o microfone e tente de novo.');
      }
      showMusicStatus('Entendendo...');
      musicClosed = false; // quem pede quer ouvir
      renderMusic();
      socket.emit('music-voice', { audio: wavFrom(samples, 16000) }, (res) => {
        setMicButton('idle');
        if (res?.ok) {
          $('music-input').value = '';
          showMusicStatus(`Ouvi: “${res.heard}”`);
        } else {
          if (res?.heard) $('music-input').value = res.heard; // dá para corrigir e pedir digitando
          showMusicError(res?.error || 'Não deu certo. Tente de novo.');
        }
      });
    } catch {
      setMicButton('idle');
      showMusicError('A gravação ficou curta demais. Clique, fale e clique de novo.');
    }
  };
  recorder.start();
  setMicButton('recording');
  showMusicStatus('Ouvindo... fale o nome da música e clique de novo');
}

$('music-mic').onclick = () => {
  if (voiceRecorder) return voiceRecorder.state === 'recording' && voiceRecorder.stop();
  startVoiceRequest();
};
