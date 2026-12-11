// Teste de interface do Squadz no Chrome de verdade (oculto), contra um servidor temporário com banco descartável.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39872;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui-'));
const OUT = __dirname;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(page, fn, arg, ms = 4000) {
  try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; }
}

async function login(browser, nome) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && pageErrors.push('console: ' + m.text()));
  // Notification falsa: registra o que o app tentou mostrar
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
  page.pageErrors = pageErrors;
  return page;
}

const rowOf = (page, texto) => page.evaluateHandle((t) => [...document.querySelectorAll('#messages .msg')].find((r) => r.textContent.includes(t)), texto);
async function hoverClick(page, texto, title) {
  const row = (await rowOf(page, texto)).asElement();
  if (!row) throw new Error('mensagem não achada: ' + texto);
  await row.hover();
  const btn = await row.$(`.msg-actions button[title="${title}"]`);
  if (!btn) throw new Error('botão não existe: ' + title);
  await btn.click();
}
async function send(page, texto) {
  await page.click('#msg-input');
  await page.type('#msg-input', texto);
  await page.keyboard.press('Enter');
}
const hasMsg = (page, texto) => until(page, (t) => [...document.querySelectorAll('#messages .msg')].some((r) => r.textContent.includes(t)), texto);

async function main() {
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--no-sandbox'] });
  try {
    const A = await login(browser, 'alice');
    const B = await login(browser, 'bob');
    ok(true, 'duas contas entram pela interface');

    await send(A, 'olá pessoal, bom dia');
    ok(await hasMsg(B, 'olá pessoal'), 'bob recebe a mensagem da alice');

    // ---- responder ----
    await hoverClick(B, 'olá pessoal', 'Responder');
    ok(await until(B, () => !document.getElementById('reply-bar').classList.contains('hidden')), 'barra "Respondendo a…" aparece');
    const barText = await B.$eval('#reply-text', (e) => e.textContent);
    ok(/alice/.test(barText) && /olá pessoal/.test(barText), 'barra mostra o autor e o trecho', barText);
    await send(B, 'resposta do bob');
    ok(await hasMsg(A, 'resposta do bob'), 'alice recebe a resposta');
    const quote = await A.evaluate(() => document.querySelector('.msg-reply')?.textContent || '');
    ok(/alice/.test(quote) && /olá pessoal/.test(quote), 'resposta mostra a citação', quote);
    ok(await B.$eval('#reply-bar', (e) => e.classList.contains('hidden')), 'barra de resposta some depois de enviar');

    // ---- reação ----
    await hoverClick(B, 'olá pessoal', 'Reagir');
    ok(await until(B, () => document.querySelector('.react-pop')), 'seletor de reações abre');
    await B.screenshot({ path: path.join(OUT, 'pop.png') });
    await B.click('.react-pop button');
    ok(await until(A, () => document.querySelector('.reaction')), 'alice vê a reação do bob');
    await A.hover('#messages .msg:last-child');
    await A.screenshot({ path: path.join(OUT, 'react.png') });
    ok(await until(B, () => document.querySelector('.reaction.mine')), 'a reação é marcada como "minha" pro bob');
    await B.click('.reaction.mine');
    ok(await until(A, () => !document.querySelector('.reaction')), 'clicar na reação de novo remove');

    // ---- editar ----
    await hoverClick(A, 'olá pessoal', 'Editar');
    ok(await until(A, () => document.querySelector('.msg-edit')), 'campo de edição aparece na linha');
    await A.keyboard.down('Control'); await A.keyboard.press('a'); await A.keyboard.up('Control');
    await A.keyboard.type('oi pessoal, editado');
    await A.keyboard.press('Enter');
    ok(await until(B, () => [...document.querySelectorAll('#messages .msg')].some((r) => /oi pessoal, editado/.test(r.textContent) && /\(editado\)/.test(r.textContent))), 'bob vê o texto novo com "(editado)"');
    const q2 = await B.evaluate(() => [...document.querySelectorAll('.msg-reply')].map((e) => e.textContent).join('|'));
    ok(/oi pessoal, editado/.test(q2), 'a citação na resposta também mostra o texto novo', q2);
    // bob não tem botão de editar na mensagem da alice
    const row = (await rowOf(B, 'oi pessoal, editado')).asElement();
    await row.hover();
    ok(!(await row.$('.msg-actions button[title="Editar"]')), 'bob NÃO vê Editar na mensagem da alice');
    ok(!(await row.$('.msg-actions button[title="Apagar"]')), 'bob (membro) NÃO vê Apagar na mensagem da alice');

    // seta para cima edita a última própria
    await A.click('#msg-input');
    await A.keyboard.press('ArrowUp');
    ok(await until(A, () => document.querySelector('.msg-edit')), 'seta pra cima com a caixa vazia abre a edição da última mensagem');
    await A.keyboard.press('Escape');
    ok(await until(A, () => !document.querySelector('.msg-edit')), 'Esc cancela a edição');

    // ---- digitando ----
    await wait(2700); // o app só avisa "digitando" a cada 2,5 s por pessoa
    await B.click('#msg-input');
    await B.type('#msg-input', 'estou escrevendo');
    ok(await until(A, () => /bob está digitando/.test(document.getElementById('typing-bar').textContent)), 'alice vê "bob está digitando…"');
    await B.$eval('#msg-input', (e) => (e.value = ''));
    await wait(4300);
    ok(await until(A, () => document.getElementById('typing-bar').textContent === '', null, 3000), 'aviso some sozinho depois de 4 s');

    // ---- busca ----
    await B.click('#btn-search');
    await B.type('#search-input', 'editado');
    ok(await until(B, () => document.querySelectorAll('.search-hit').length >= 1, null, 5000), 'busca mostra resultados');
    const hit = await B.evaluate(() => document.querySelector('.search-hit')?.textContent || '');
    ok(/alice/.test(hit) && /editado/.test(hit), 'resultado mostra autor e trecho', hit);
    await B.click('.search-hit');
    ok(await until(B, () => document.querySelector('.msg.flash'), null, 2000), 'clicar no resultado destaca a mensagem');
    await B.keyboard.press('Escape');
    ok(await until(B, () => document.getElementById('search-panel').classList.contains('hidden')), 'Esc fecha a busca');

    // ---- notificação (alice "em segundo plano") ----
    await A.evaluate(() => { document.hasFocus = () => false; });
    await send(B, 'mensagem para notificar');
    ok(await until(A, () => window.__notifs.length >= 1), 'alice em segundo plano recebe notificação do sistema');
    const nt = await A.evaluate(() => window.__notifs[0]);
    ok(nt && /bob/.test(nt.t) && /mensagem para notificar/.test(nt.o.body), 'notificação traz quem mandou e o texto', JSON.stringify(nt));
    ok(await until(A, () => /^\(1\)/.test(document.title)), 'título da janela mostra "(1)" de não lida');
    await A.evaluate(() => { document.hasFocus = () => true; window.dispatchEvent(new Event('focus')); });
    ok(await until(A, () => document.title === 'Squadz'), 'voltar pra janela limpa o contador do título');
    // com a janela em primeiro plano e no canal aberto: sem notificação
    const antes = await A.evaluate(() => window.__notifs.length);
    await send(B, 'outra mensagem');
    await hasMsg(A, 'outra mensagem');
    ok((await A.evaluate(() => window.__notifs.length)) === antes, 'janela em primeiro plano NÃO notifica');

    // ---- apagar ----
    await hoverClick(A, 'oi pessoal, editado', 'Apagar');
    ok(await until(A, () => !document.getElementById('dialog').classList.contains('hidden')), 'pede confirmação antes de apagar');
    await A.click('#dialog-ok');
    ok(await until(B, () => ![...document.querySelectorAll('#messages .msg')].some((r) => /oi pessoal, editado/.test(r.textContent))), 'mensagem some pro bob');
    const gone = await B.evaluate(() => document.querySelector('.msg-reply')?.textContent || '');
    ok(/apagada/.test(gone), 'a resposta passa a mostrar "Mensagem apagada"', gone);

    // ---- menu de banir ----
    const li = await A.evaluateHandle(() => [...document.querySelectorAll('#online-list li')].find((l) => /bob/.test(l.textContent)));
    await li.asElement().click({ button: 'right' });
    ok(await until(A, () => [...document.querySelectorAll('#context-menu .menu-item')].some((b) => /Banir/.test(b.textContent))), 'admin vê "Banir…" no menu do membro');
    await A.keyboard.press('Escape');
    const li2 = await B.evaluateHandle(() => [...document.querySelectorAll('#online-list li')].find((l) => /alice/.test(l.textContent)));
    await li2.asElement().click({ button: 'right' });
    await wait(300);
    ok(!(await B.evaluate(() => [...document.querySelectorAll('#context-menu .menu-item')].some((b) => /Banir/.test(b.textContent)))), 'membro NÃO vê "Banir…"');

    await A.screenshot({ path: path.join(OUT, 'alice.png') });
    await B.screenshot({ path: path.join(OUT, 'bob.png') });
    for (const [n, p] of [['alice', A], ['bob', B]]) ok(p.pageErrors.length === 0, `sem erro de JavaScript no navegador (${n})`, p.pageErrors.join(' || '));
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
