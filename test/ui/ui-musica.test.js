// Teste de interface (Chrome de verdade) do DJ Squadz: comandos no chat, painel, fila e título malicioso.
// O nome das músicas vem de um servidor falso local; o player em si é o do YouTube, então a parte que
// confere o som tocando de verdade precisa de internet (sem ela, avisa e pula). Banco TEMPORÁRIO.
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39868, STUB_PORT = 39867;
const URL_S = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-uimusica-'));
const ATAQUE = '<img src=x onerror="window.__xss=1">';
// vídeos de demonstração da própria documentação do player do YouTube
const VIDEO1 = 'M7lc1UVf-VE', VIDEO2 = 'aqz-KE-bpKQ';
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 5000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };

const VIDEO_FALADO = 'ScMzIvxBSi4';
let audioRecebido = null; // o que chegou ao transcritor falso
const stub = http.createServer(async (req, res) => {
  if (req.url === '/ai') {
    let body = '';
    for await (const c of req) body += c;
    const wav = Buffer.from(JSON.parse(body).audio, 'base64');
    audioRecebido = { tamanho: wav.length, riff: wav.toString('latin1', 0, 4), taxa: wav.readUInt32LE(24), canais: wav.readUInt16LE(22) };
    return res.end(JSON.stringify({ result: { text: ` Toca https://youtu.be/${VIDEO_FALADO}.` } }));
  }
  const id = new URL(new URL(req.url, 'http://x').searchParams.get('url')).searchParams.get('v');
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ title: id === VIDEO2 ? ATAQUE : 'Música ' + id }));
});

async function login(browser, nome) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  page.pageErrors = [];
  page.on('pageerror', (e) => page.pageErrors.push(e.message));
  await page.goto(URL_S, { waitUntil: 'domcontentloaded' });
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
const entraVoz = (page) => page.evaluate(() => document.querySelector('#voice-channels .channel').click());

// escuta o que o player do YouTube conta para a página
const ouvePlayer = (page) => page.evaluate(() => {
  window.__yt = { state: null, time: null, volume: null };
  window.addEventListener('message', (e) => {
    if (!String(e.origin).includes('youtube')) return;
    try {
      const d = JSON.parse(e.data);
      if (d.info && typeof d.info === 'object') {
        if ('playerState' in d.info) window.__yt.state = d.info.playerState;
        if ('currentTime' in d.info) window.__yt.time = d.info.currentTime;
        if ('volume' in d.info) window.__yt.volume = d.info.volume;
        if ('muted' in d.info) window.__yt.muted = d.info.muted;
        if ('duration' in d.info) window.__yt.duration = d.info.duration;
      }
    } catch {}
  });
});

async function main() {
  await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r));
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0', YT_OEMBED_URL: `http://127.0.0.1:${STUB_PORT}/`, YOUTUBE_API_KEY: '', CF_ACCOUNT_ID: 'conta', CF_AI_TOKEN: 'token', CF_AI_URL: `http://127.0.0.1:${STUB_PORT}/ai` },
  });
  for (let i = 0; i < 50 && !(await fetch(URL_S).then(() => true).catch(() => false)); i++) await wait(200);
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  try {
    const A = await login(browser, 'alice');
    const B = await login(browser, 'bobby');
    await ouvePlayer(A);

    // ---- canal de instruções: só leitura ----
    const abre = (page, nome) => page.evaluate((n) => [...document.querySelectorAll('#text-channels .channel')].find((c) => c.textContent.includes(n)).click(), nome);
    ok(await B.$eval('#text-channels .channel.active', (c) => c.textContent.includes('geral')), 'quem entra cai no #geral, não nas instruções');
    await abre(B, 'DJ Squadz');
    ok(await until(B, () => document.querySelector('#messages .guide')?.textContent.includes('/pular')), 'o canal mostra as instruções');
    ok(await B.$eval('#msg-form', (f) => f.classList.contains('hidden')), 'o canal não tem caixa de texto');
    ok(await B.$eval('#messages .guide', (g) => g.textContent.includes('/tocar link') && !g.textContent.includes('/tocar nome')), 'sem a busca ligada, as instruções falam só em link');
    await A.click('#text-channels .channel:last-child', { button: 'right' });
    ok(await A.evaluate(() => ![...document.querySelectorAll('body *')].some((n) => n.offsetParent && n.children.length === 0 && n.textContent.trim() === 'Excluir')), 'nem admin tem o menu de renomear e excluir no canal');
    await B.screenshot({ path: path.join(os.tmpdir(), 'squadz-guia.png') });
    await abre(B, 'geral');
    ok(await until(B, () => !document.querySelector('#msg-form').classList.contains('hidden') && !document.querySelector('#messages .guide')), 'voltar para outro canal devolve a caixa de texto');

    // ---- comando fora de sala de voz não vira mensagem nem some ----
    await send(A, `/tocar https://youtu.be/${VIDEO1}`);
    ok(await until(A, () => document.querySelector('#composer-error').textContent.includes('sala de voz')), 'fora da sala, o comando explica o que fazer');
    ok(await A.$eval('#msg-input', (i) => i.value.startsWith('/tocar')), 'o comando barrado continua na caixa de texto');
    ok(!(await A.$eval('#messages', (m) => m.textContent.includes('/tocar'))), 'o comando não vira mensagem no chat');
    await A.$eval('#msg-input', (i) => { i.value = ''; });

    await entraVoz(A);
    await entraVoz(B);
    ok(await until(A, () => !document.querySelector('#voice-panel').classList.contains('hidden')), 'alice entrou na sala');
    await until(B, () => !document.querySelector('#voice-panel').classList.contains('hidden'));
    ok(await A.$eval('#music-panel', (p) => p.classList.contains('hidden')), 'sem música, o painel não ocupa espaço');

    // a música sai pelo player do YouTube: o cancelamento de eco tem que cobrir o som do PC inteiro
    const eco = await A.evaluate(() => micStream?.getAudioTracks()[0]?.getSettings().echoCancellation);
    ok(eco === 'all', 'o microfone cancela o eco de todo o som do PC', String(eco));

    // ---- /tocar ----
    await send(A, `/tocar https://youtu.be/${VIDEO1}`);
    ok(await until(A, (v) => document.querySelector('#music-now').textContent.includes(v), VIDEO1), 'alice vê o que está tocando');
    ok(await until(B, (v) => document.querySelector('#music-now').textContent.includes('alice') && document.querySelector('#music-player iframe')?.src.includes(v), VIDEO1), 'o painel abre sozinho para bobby, com o player');
    ok(!(await A.$eval('#messages', (m) => m.textContent.includes('/tocar'))), '/tocar não aparece no chat');

    // ---- /p com título malicioso, na fila ----
    await send(B, `/p https://youtu.be/${VIDEO2}`);
    ok(await until(A, () => document.querySelectorAll('#music-queue li:not(.empty)').length === 1), 'o pedido de bobby entra na fila de alice');
    ok(await A.$eval('#music-queue', (q, t) => q.textContent.includes(t), ATAQUE), 'título malicioso aparece como texto');
    ok(await A.evaluate(() => !window.__xss && !document.querySelector('#music-panel img')), 'título malicioso não vira HTML');

    // ---- pedir falando (o Chrome de teste tem um microfone falso que apita) ----
    ok(await B.$eval('#music-mic', (b) => !b.classList.contains('hidden') && !!b.querySelector('svg')), 'com a chave da Cloudflare, aparece o botão do microfone');
    await B.click('#music-mic');
    ok(await until(B, () => document.querySelector('#music-mic').classList.contains('recording')), 'clicar no microfone começa a gravar');
    await wait(1500);
    await B.click('#music-mic');
    ok(await until(A, () => document.querySelectorAll('#music-queue li:not(.empty)').length === 2, null, 8000), 'o pedido falado entra na fila da sala');
    ok(await until(B, (v) => document.querySelector('#music-error').textContent.includes('Ouvi') && document.querySelector('#music-error').textContent.includes(v), VIDEO_FALADO), 'quem pediu vê o que foi entendido');
    ok(audioRecebido?.riff === 'RIFF' && audioRecebido.taxa === 16000 && audioRecebido.canais === 1 && audioRecebido.tamanho > 16000, 'o áudio chega como WAV 16 kHz mono', JSON.stringify(audioRecebido));
    ok(await B.$eval('#music-mic', (b) => !b.classList.contains('recording') && !b.disabled), 'o botão volta ao normal');
    // tira o pedido falado da fila: o resto do teste conta com só uma música esperando
    await B.evaluate(() => [...document.querySelectorAll('#music-queue li')].at(-1).querySelector('button').click());
    ok(await until(A, () => document.querySelectorAll('#music-queue li:not(.empty)').length === 1), 'o pedido falado sai da fila como qualquer outro');

    // ---- mensagem normal com barra continua sendo mensagem ----
    await send(A, '/naoecomando oi');
    ok(await until(B, () => [...document.querySelectorAll('#messages .msg')].some((m) => m.textContent.includes('/naoecomando oi'))), 'barra que não é comando vira mensagem normal');

    // ---- o player de verdade ----
    const online = await until(A, () => window.__yt.state === 1, null, 20000);
    if (!online) console.log('AVISO o player do YouTube não tocou aqui (sem internet ou autoplay bloqueado): pulando a parte do som');
    else {
      ok(true, 'o player do YouTube toca e avisa a página');
      await A.screenshot({ path: path.join(os.tmpdir(), 'squadz-musica.png') });
      // pausar para a sala
      await B.click('#music-pause');
      ok(await until(A, () => window.__yt.state === 2, null, 8000), 'bobby pausa e o player de alice para');
      await B.click('#music-pause');
      ok(await until(A, () => window.__yt.state === 1, null, 8000), 'bobby continua e o player de alice volta');
      // ensurdecer tira o som da música (quem confirma é o próprio player)
      await A.click('#btn-deafen');
      const mudo = await until(A, () => window.__yt.muted === true, null, 8000);
      ok(mudo, 'ensurdecer silencia a música', await A.evaluate(() => JSON.stringify(window.__yt)));
      await A.click('#btn-deafen');
      const volta = await until(A, () => window.__yt.muted === false && window.__yt.volume === 40, null, 8000);
      ok(volta, 'voltar o som devolve o volume escolhido', await A.evaluate(() => JSON.stringify(window.__yt)));

      // esconder o vídeo: a música tem que continuar andando no player de verdade
      await A.click('#music-hide');
      await wait(500);
      const inicio = await A.evaluate(() => window.__yt.time);
      await wait(6000);
      const esc = await A.evaluate(() => { const r = document.querySelector('#music-player iframe').getBoundingClientRect(); return { ...window.__yt, direita: r.right }; });
      ok(esc.direita <= 0, 'escondido, o vídeo sai da tela', JSON.stringify(esc));
      ok(esc.state === 1 && esc.time - inicio >= 3, 'escondido, a música continua tocando', `de ${inicio} para ${JSON.stringify(esc)}`);
      await B.click('#music-pause');
      ok(await until(A, () => window.__yt.state === 2, null, 8000), 'escondido, o player continua obedecendo à sala');
      await B.click('#music-pause');
      ok(await until(A, () => window.__yt.state === 1, null, 8000), 'e volta a tocar');
      await A.click('#music-hide');
      await wait(300);
      ok(await A.$eval('#music-player iframe', (f) => f.getBoundingClientRect().left > 0), 'mostrar traz o vídeo de volta, sem recarregar');

      // quem entra depois cai no mesmo ponto da sala, sem ninguém pedir nada
      await wait(12000);
      const C = await login(browser, 'carol');
      await ouvePlayer(C);
      await entraVoz(C);
      ok(await until(C, () => window.__yt.state === 1 && window.__yt.time > 5, null, 25000), 'quem entra depois toca sozinho, já no meio da música', await C.evaluate(() => JSON.stringify(window.__yt)));
      await wait(3000);
      const [ta, tc] = [await A.evaluate(() => window.__yt.time), await C.evaluate(() => window.__yt.time)];
      ok(Math.abs(ta - tc) <= 4, 'alice e carol ouvem o mesmo ponto', `alice ${ta}, carol ${tc}`);
      await C.close();

      // quando a música acaba de verdade no player, a próxima entra sozinha
      await A.evaluate(() => {
        musicLastSeek = Date.now() + 60000; // o acerto de sincronia não pode desfazer o salto para o fim
        ytCommand(musicFrame, 'seekTo', [window.__yt.duration - 1, true]);
      });
      ok(await until(B, () => document.querySelector('#music-now').textContent.includes('onerror'), null, 20000), 'a música acaba e a próxima da fila entra sozinha');
      // volta para a primeira para o resto do teste ter o que pular
      await send(B, `/tocar https://youtu.be/${VIDEO2}`);
      await wait(500);
      // pular carrega a próxima no mesmo player
      await A.evaluate(() => { window.__yt.time = null; });
      await B.click('#music-skip');
      ok(await until(A, () => document.querySelector('#music-now').textContent.includes('onerror')), 'pular mostra a próxima');
      ok(await until(A, () => window.__yt.state === 1 && window.__yt.time !== null && window.__yt.time < 15, null, 20000), 'a próxima música toca do começo');
    }

    // ---- fechar para só para quem fechou ----
    await A.click('#music-close');
    ok(await A.evaluate(() => document.querySelector('#music-panel').classList.contains('hidden') && !document.querySelector('#music-player iframe')), 'fechar o painel tira o player');
    ok(await B.$eval('#music-player', (p) => !!p.querySelector('iframe')), 'bobby continua ouvindo');
    await A.click('#btn-music');
    ok(await until(A, () => !!document.querySelector('#music-player iframe')), 'abrir de novo volta a tocar');

    // ---- parar é só de admin ----
    const botaoParar = (p) => p.$eval('#music-stop', (b) => b.getBoundingClientRect().width > 0);
    ok(await botaoParar(A), 'admin vê o botão de parar');
    ok(!(await botaoParar(B)), 'membro comum não vê o botão de parar');
    await send(B, '/parar');
    await wait(400);
    ok(await B.$eval('#music-player', (p) => !!p.querySelector('iframe')), '/parar de membro comum não para a música');

    // ---- /parar ----
    await send(A, '/parar');
    ok(await until(B, () => document.querySelector('#music-panel').classList.contains('hidden')), '/parar fecha o painel de quem não abriu de propósito');
    ok(await until(A, () => document.querySelector('#music-now').textContent.includes('Nada tocando')), 'quem abriu de propósito vê que acabou', await A.$eval('#music-now', (n) => n.textContent));

    // ---- sair da sala tira a música ----
    await send(B, `/tocar https://youtu.be/${VIDEO1}`);
    await until(A, () => !!document.querySelector('#music-player iframe'));
    await A.click('#btn-leave');
    ok(await until(A, () => document.querySelector('#music-panel').classList.contains('hidden') && !document.querySelector('#music-player iframe')), 'sair da sala tira o player');

    ok(A.pageErrors.length === 0 && B.pageErrors.length === 0, 'nenhum erro de JavaScript na página', JSON.stringify([A.pageErrors, B.pageErrors]));
  } finally {
    await browser.close();
    server.kill();
    stub.close();
    stub.closeAllConnections();
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
