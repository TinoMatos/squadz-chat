// Teste de interface (Chrome de verdade): clicar na foto amplia sem trocar de sala, e o botão de vídeo pequeno.
// Servidor e banco TEMPORÁRIOS.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39896;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui-foto-'));
const SHOTS = process.env.SHOTS_DIR; // opcional: onde salvar capturas para olhar o resultado
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 6000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };
const shot = async (page, nome) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${nome}.png`) }); };

async function entrar(browser, nome) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1080, height: 1920 });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login:not(.hidden)');
  await page.click('#login-switch');
  await page.type('#login-name', nome);
  await page.type('#login-email', `${nome}@teste.com`);
  await page.type('#login-pass', 'senha123');
  await page.click('#login-submit');
  await page.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
  await until(page, () => document.querySelector('#voice-channels .channel'));
  return page;
}
const entrarNaSala = async (page, indice) => {
  await page.evaluate((i) => document.querySelectorAll('#voice-channels .channel')[i].click(), indice);
  await until(page, (i) => currentVoice === channels.voice[i].id, indice);
};
const lightbox = (page) => page.evaluate(() => {
  const box = document.querySelector('.lightbox'), img = box.querySelector('img'), r = img.getBoundingClientRect();
  return { aberto: !box.classList.contains('hidden'), src: img.getAttribute('src'), w: r.width, h: r.height };
});
const fechar = async (page) => { await page.evaluate(() => document.querySelector('.lightbox').click()); await wait(50); };

async function main() {
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  try {
    const alice = await entrar(browser, 'alice');
    const bob = await entrar(browser, 'bob');
    const erros = [];
    alice.on('pageerror', (e) => erros.push(e.message));

    // bob põe uma foto pequena, de 64 px
    const salvo = await bob.evaluate(async () => {
      const c = Object.assign(document.createElement('canvas'), { width: 64, height: 64 });
      const g = c.getContext('2d'); g.fillStyle = '#e33'; g.fillRect(0, 0, 64, 64);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      const data = await blob.arrayBuffer();
      return new Promise((r) => socket.emit('update-profile', { name: 'bob', email: 'bob@teste.com', avatar: { type: 'image/png', data } }, r));
    });
    ok(salvo?.ok && salvo.user.avatar, 'bob salva a foto', JSON.stringify(salvo));
    await entrarNaSala(bob, 0);
    await entrarNaSala(alice, 1);
    const salaAntes = await alice.evaluate(() => currentVoice);
    const itemFoto = () => alice.evaluate(() => [...document.querySelectorAll('body *')].some((e) => e.children.length === 0 && e.textContent.trim() === 'Ver foto do perfil' && e.getBoundingClientRect().height > 0));
    const clicarItemFoto = () => alice.evaluate(() => [...document.querySelectorAll('body *')].find((e) => e.children.length === 0 && e.textContent.trim() === 'Ver foto do perfil' && e.getBoundingClientRect().height > 0).click());
    const fecharMenu = async () => { await alice.keyboard.press('Escape'); await alice.mouse.click(640, 1000); await wait(100); };
    ok(salaAntes && await until(alice, () => [...document.querySelectorAll('.voice-user')].some((v) => v.textContent.includes('bob'))), 'o bob aparece na lista de voz');
    const seletorBob = await alice.evaluate(() => { const v = [...document.querySelectorAll('.voice-user')].find((x) => x.textContent.includes('bob')); v.id = 'voz-bob'; return '#voz-bob'; });

    // ---- clicar na foto não faz mais nada, e o cursor é o normal ----
    ok(await alice.$eval(seletorBob + ' .avatar', (e) => getComputedStyle(e).cursor !== 'zoom-in'), 'sem o cursor de lupa');
    await alice.click(seletorBob + ' .avatar');
    await wait(300);
    ok(!(await lightbox(alice)).aberto, 'clicar na foto não abre nada');

    // ---- na lista de voz: pelo menu ----
    await alice.click(seletorBob, { button: 'right' });
    await wait(150);
    ok(await itemFoto(), 'o menu da lista de voz tem "Ver foto do perfil"');
    await shot(alice, 'menu-ver-foto');
    await clicarItemFoto();
    await wait(400);
    const l = await lightbox(alice);
    ok(l.aberto && l.src === salvo.user.avatar, 'o item abre a foto', JSON.stringify(l));
    ok(l.w >= 500 && l.h >= 500, 'foto pequena fica grande', JSON.stringify(l));
    ok((await alice.evaluate(() => currentVoice)) === salaAntes, 'ver a foto não troca de sala');
    await shot(alice, 'foto-ampliada');
    await fechar(alice);
    ok(!(await lightbox(alice)).aberto, 'clicar de novo fecha');

    // ---- na lista de pessoas ----
    const membroBob = await alice.evaluate(() => { const v = [...document.querySelectorAll('.members li')].find((x) => x.textContent.includes('bob')); v.id = 'membro-bob'; return '#membro-bob'; });
    await alice.click(membroBob, { button: 'right' });
    await wait(150);
    ok(await itemFoto(), 'o menu da lista de pessoas tem "Ver foto do perfil"');
    await clicarItemFoto();
    await wait(100);
    ok((await lightbox(alice)).aberto, 'e abre a foto');
    await fechar(alice);

    // ---- na mensagem: botão direito na foto ----
    await bob.evaluate(() => new Promise((r) => socket.emit('message', { text: 'oi' }, r)));
    ok(await until(alice, () => [...document.querySelectorAll('.msg')].some((m) => m.textContent.includes('oi'))), 'a mensagem chega');
    await alice.click('.msg .avatar', { button: 'right' });
    await wait(150);
    ok(await itemFoto(), 'botão direito na foto da mensagem tem "Ver foto do perfil"');
    await clicarItemFoto();
    await wait(100);
    ok((await lightbox(alice)).aberto, 'e abre a foto');
    await fechar(alice);

    // ---- quem não tem foto não ganha o item ----
    await bob.evaluate(() => new Promise((r) => socket.emit('update-profile', { name: 'bob', email: 'bob@teste.com', avatar: null }, r)));
    await wait(300);
    const membroSemFoto = await alice.evaluate(() => { const v = [...document.querySelectorAll('.members li')].find((x) => x.textContent.includes('bob')); v.id = 'membro-sem-foto'; return '#membro-sem-foto'; });
    await alice.click(membroSemFoto, { button: 'right' });
    await wait(150);
    ok(!(await itemFoto()), 'quem não tem foto não mostra o item');
    await fecharMenu();

    // ---- vídeo pequeno ----
    const medir = () => alice.evaluate(() => {
      const r = (id) => { const b = document.querySelector(id).getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, right: b.right, bottom: b.bottom }; };
      return { painel: r('#music-panel'), player: r('#music-player'), menu: r('.music-side'), botao: document.getElementById('music-compact').title };
    });
    await alice.evaluate(() => document.getElementById('music-panel').classList.remove('hidden'));
    await wait(150);
    let m = await medir();
    ok(m.player.w > 400 && m.menu.y >= m.player.bottom && m.botao === 'Diminuir o vídeo', 'em pé, começa grande, com o menu embaixo', JSON.stringify(m));
    const grande = m.painel.h;
    await alice.click('#music-compact');
    await wait(150);
    m = await medir();
    ok(m.player.w === 200 && m.player.h === 200, 'o botão reduz o vídeo a 200×200, o mínimo do YouTube', JSON.stringify(m.player));
    ok(m.menu.x >= m.player.right && m.menu.w > 200, 'o menu vai para o lado', JSON.stringify(m.menu));
    ok(m.painel.h < grande * 0.7, 'o painel ocupa bem menos altura', `${m.painel.h} de ${grande}`);
    ok(m.botao === 'Aumentar o vídeo', 'o botão passa a oferecer aumentar', m.botao);
    await shot(alice, 'video-pequeno');
    await alice.setViewport({ width: 1920, height: 1080 });
    await wait(150);
    m = await medir();
    ok(m.player.w === 200 && m.player.h === 200, 'deitado, também fica em 200×200', JSON.stringify(m.player));
    await alice.setViewport({ width: 1080, height: 1920 });
    await alice.reload({ waitUntil: 'domcontentloaded' });
    await alice.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
    await alice.evaluate(() => document.getElementById('music-panel').classList.remove('hidden'));
    await wait(150);
    m = await medir();
    ok(m.player.w === 200, 'a preferência fica guardada ao recarregar', JSON.stringify(m.player));
    await alice.click('#music-compact');
    await wait(150);
    m = await medir();
    ok(m.player.w > 400 && m.menu.y >= m.player.bottom, 'aumentar volta como era', JSON.stringify(m));

    // ---- esconder o vídeo: fica só o nome e o menu ----
    const altura = (await medir()).painel.h;
    const icone = () => alice.$eval('#music-hide', (b) => ({ svg: !!b.querySelector('svg'), linhas: b.querySelectorAll('path').length, texto: b.textContent.trim() }));
    let ic = await icone();
    ok(ic.svg && ic.linhas === 2 && !ic.texto, 'o botão mostra o olho riscado, sem emoji', JSON.stringify(ic));
    await alice.click('#music-hide');
    await wait(150);
    ic = await icone();
    ok(ic.svg && ic.linhas === 1, 'escondido, mostra o olho aberto', JSON.stringify(ic));
    m = await medir();
    ok(m.player.right <= 0, 'esconder tira o vídeo da tela', JSON.stringify(m.player));
    ok(m.player.w === 200 && m.player.h === 200, 'fora da tela, o player continua existindo', JSON.stringify(m.player));
    ok(m.painel.h < altura / 2 && m.menu.x < 400, 'o painel fica só com o menu, na largura toda', JSON.stringify(m));
    ok(m.botao === 'Diminuir o vídeo' && !(await alice.$eval('#music-compact', (b) => b.getBoundingClientRect().width > 0)), 'o botão de diminuir some');
    ok(await alice.$eval('#music-hide', (b) => b.title === 'Mostrar o vídeo'), 'o botão passa a oferecer mostrar');
    await shot(alice, 'video-escondido');
    await alice.reload({ waitUntil: 'domcontentloaded' });
    await alice.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
    await alice.evaluate(() => document.getElementById('music-panel').classList.remove('hidden'));
    await wait(150);
    m = await medir();
    ok(m.player.right <= 0, 'a escolha fica guardada ao recarregar', JSON.stringify(m.player));
    await alice.click('#music-hide');
    await wait(150);
    m = await medir();
    ok(m.player.w > 400 && m.player.x > 0, 'mostrar volta como era', JSON.stringify(m.player));

    ok(erros.length === 0, 'nenhum erro de JavaScript na página', erros.join(' | '));
  } catch (e) {
    ok(false, 'o teste rodou até o fim', e.stack);
  } finally {
    await browser.close();
    server.kill();
    await wait(500); // o Windows só libera o banco depois que o processo sai
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main();
