// Teste de interface (Chrome de verdade) da segunda leva: não lidas, menções, sugestão de @, mensagens antigas,
// registro de moderação e limite de velocidade. Servidor e banco TEMPORÁRIOS.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');
const { DatabaseSync } = require('node:sqlite');

const PORT = 39874;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui2-'));
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 4000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };

async function login(browser, nome) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  page.pageErrors = [];
  page.on('pageerror', (e) => page.pageErrors.push(e.message));
  await page.evaluateOnNewDocument(() => {
    window.__notifs = [];
    window.Notification = class { constructor(t, o) { window.__notifs.push({ t, o }); } close() {} static get permission() { return 'granted'; } static requestPermission() { return Promise.resolve('granted'); } };
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.click('#login-switch');
  await page.type('#login-name', nome);
  await page.type('#login-email', nome + '@teste.com');
  await page.type('#login-pass', 'senha123');
  await page.click('#login-submit');
  await page.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
  await until(page, () => document.querySelector('#text-channels .channel.active'), null, 6000);
  return page;
}
const send = async (page, texto) => { await page.click('#msg-input'); await page.type('#msg-input', texto); await page.keyboard.press('Enter'); };
const openChannel = (page, nome) => page.evaluate((n) => [...document.querySelectorAll('#text-channels .channel')].find((c) => c.textContent.includes(n)).click(), nome);
const hasMsg = (page, t) => until(page, (x) => [...document.querySelectorAll('#messages .msg')].some((r) => r.textContent.includes(x)), t);

async function main() {
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--no-sandbox'] });
  try {
    const A = await login(browser, 'alice');
    const B = await login(browser, 'bob');
    ok(true, 'duas contas entram');

    // ---- não lidas ----
    await openChannel(B, 'jogos');
    await until(B, () => document.getElementById('channel-title').textContent === 'jogos');
    await send(A, 'mensagem comum no geral');
    ok(await until(B, () => document.querySelector('#text-channels .channel.unread .unread-badge')), 'bob em #jogos vê o contador de não lidas em #geral');
    ok(await B.evaluate(() => document.querySelector('#text-channels .channel.unread .unread-badge').textContent === '1'), 'contador mostra 1');
    ok(await B.evaluate(() => !document.querySelector('.unread-badge.mention')), 'mensagem comum NÃO é marcada como menção');
    await openChannel(B, 'geral');
    ok(await until(B, () => !document.querySelector('#text-channels .unread-badge')), 'abrir o canal zera o contador');

    // ---- menção ----
    await openChannel(B, 'jogos');
    await wait(2100);
    await send(A, 'ei @bob chega aí');
    ok(await until(B, () => document.querySelector('.unread-badge.mention')), 'menção em outro canal fica vermelha');
    await openChannel(B, 'geral');
    ok(await until(B, () => document.querySelector('.msg-text .mention.me')), 'no canal, o @bob aparece destacado como "eu"');
    ok(await until(B, () => document.querySelector('.msg.mentions-me')), 'a mensagem que cita o bob fica realçada');
    const aliceVe = await A.evaluate(() => document.querySelector('.msg-text .mention') ? document.querySelector('.msg-text .mention').classList.contains('me') : null);
    ok(aliceVe === false, 'pra alice o @bob aparece destacado, mas não como "eu"');

    // ---- sugestão ao digitar @ ----
    await A.click('#msg-input');
    await A.type('#msg-input', 'olha @bo');
    ok(await until(A, () => !document.getElementById('mention-pop').classList.contains('hidden')), 'digitar @bo abre a sugestão');
    ok(await A.evaluate(() => document.querySelector('#mention-pop .mention-item')?.textContent.includes('bob')), 'sugere o bob');
    await A.keyboard.press('Enter');
    ok(await A.$eval('#msg-input', (e) => e.value === 'olha @bob '), 'Enter completa com "@bob "', await A.$eval('#msg-input', (e) => e.value));
    ok(await A.$eval('#mention-pop', (e) => e.classList.contains('hidden')), 'sugestão fecha depois de escolher');
    await A.$eval('#msg-input', (e) => (e.value = ''));
    await A.type('#msg-input', 'e @zzzz');
    await wait(200);
    ok(await A.$eval('#mention-pop', (e) => e.classList.contains('hidden')), 'sem ninguém com esse nome, não abre sugestão');
    await A.$eval('#msg-input', (e) => (e.value = ''));

    // ---- registro de moderação ----
    const bobId = await A.evaluate(() => onlineMembers.find((m) => m.name === 'bob').id);
    await A.evaluate((id) => socket.emit('set-role', { userId: id, role: 'mod', serverId: currentServer }), bobId);
    await wait(400);
    const icon = await A.$('#server-list .server-icon');
    await icon.click({ button: 'right' });
    ok(await until(A, () => [...document.querySelectorAll('#context-menu .menu-item')].some((b) => /Registro de moderação/.test(b.textContent))), 'admin vê "Registro de moderação…" no menu do servidor');
    await A.evaluate(() => [...document.querySelectorAll('#context-menu .menu-item')].find((b) => /Registro de moderação/.test(b.textContent)).click());
    ok(await until(A, () => !document.getElementById('modlog').classList.contains('hidden')), 'o registro abre');
    const linha = await A.evaluate(() => document.querySelector('#modlog-list .modlog-row')?.textContent || '');
    ok(/alice mudou o cargo de bob para Moderador/.test(linha), 'mostra quem mudou o cargo de quem', linha);
    await A.keyboard.press('Escape');
    ok(await until(A, () => document.getElementById('modlog').classList.contains('hidden')), 'Esc fecha o registro');

    // ---- mensagens antigas ----
    const db = new DatabaseSync(path.join(DATA, 'chat.db'));
    const geralId = db.prepare("SELECT id FROM channels WHERE name = 'geral'").get().id;
    const aliceId = db.prepare("SELECT id FROM users WHERE username = 'alice'").get().id;
    const ins = db.prepare('INSERT INTO messages (channel, user_id, text, time) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < 150; i++) ins.run(String(geralId), aliceId, 'antiga ' + String(i).padStart(3, '0'), Date.now() - (400 - i) * 1000);
    db.close();
    await A.reload({ waitUntil: 'domcontentloaded' });
    await A.waitForSelector('#app:not(.hidden)');
    await until(A, () => document.querySelectorAll('#messages .msg').length > 50, null, 6000);
    const n0 = await A.evaluate(() => document.querySelectorAll('#messages .msg').length);
    ok(n0 === 100, 'depois de recarregar aparecem só as 100 mais recentes', String(n0));
    ok(await A.evaluate(() => !document.body.textContent.includes('antiga 000')), 'a mais antiga ainda não está na tela');
    await A.evaluate(() => { document.getElementById('messages').scrollTop = 0; });
    ok(await until(A, () => document.querySelectorAll('#messages .msg').length > 100, null, 5000), 'rolar até o topo carrega mensagens mais antigas');
    const ancora = await A.evaluate(() => { const b = document.getElementById('messages'); return b.scrollTop > 100; });
    ok(ancora, 'a leitura não pula pro topo depois de carregar (continua no mesmo ponto)');
    await A.evaluate(() => { document.getElementById('messages').scrollTop = 0; });
    ok(await until(A, () => document.body.textContent.includes('antiga 000'), null, 5000), 'continuar rolando chega na mensagem mais antiga');
    // buscar e pular até uma mensagem que NÃO estava carregada
    await A.reload({ waitUntil: 'domcontentloaded' });
    await A.waitForSelector('#app:not(.hidden)');
    await until(A, () => document.querySelectorAll('#messages .msg').length === 100, null, 6000);
    await A.click('#btn-search');
    await A.type('#search-input', 'antiga 005');
    ok(await until(A, () => document.querySelector('.search-hit'), null, 5000), 'busca acha mensagem que não está carregada');
    await A.click('.search-hit');
    ok(await until(A, () => document.querySelector('.msg.flash'), null, 6000), 'clicar no resultado carrega o que falta e destaca a mensagem');
    await A.keyboard.press('Escape');

    // ---- limite de velocidade ----
    await wait(10500);
    for (let i = 1; i <= 10; i++) await send(A, 'f' + i);
    ok(await until(A, () => /rápido demais/.test(document.getElementById('composer-error').textContent), null, 4000), 'flood mostra "rápido demais"');
    // o 'rápido demais' aparece já na 9ª; a resposta da 10ª (que devolve o texto) pode chegar um pouco depois
    await until(A, () => document.getElementById('msg-input').value, null, 4000);
    const restaurado = await A.$eval('#msg-input', (e) => e.value);
    // o teste continua digitando depois do bloqueio, então pode ter mais de um "fN" na caixa
    ok(/^(f\d+)+$/.test(restaurado), 'o texto barrado volta pra caixa em vez de se perder', restaurado);

    for (const [n, p] of [['alice', A], ['bob', B]]) ok(p.pageErrors.length === 0, `sem erro de JavaScript (${n})`, p.pageErrors.join(' || '));
  } catch (e) {
    falhas++; console.log('ERRO NO TESTE:', e.stack || e);
  } finally {
    await browser.close().catch(() => {});
    server.kill();
    await wait(300);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
    console.log(`\n${total - falhas}/${total} passaram` + (falhas ? `, ${falhas} FALHARAM` : ''));
    process.exit(falhas ? 1 : 0);
  }
}
main();
