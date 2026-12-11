# Squadz

Chat estilo Discord: canais de texto, salas de voz, câmera e transmissão de tela.

- **Servidor:** Node 24, Express, Socket.IO e SQLite nativo (`node:sqlite`), tudo em `server.js`.
- **Cliente:** HTML, JS e CSS puros, sem build (`public/`). Voz e vídeo por WebRTC, com supressão de ruído RNNoise.
- **App do Windows:** Electron, em `desktop/`. **Android:** Trusted Web Activity, em `android/`.

## Rodando

```
npm install
node server.js
```

Abre em http://localhost:8080. Os dados ficam em `data/` (ou em `DATA_DIR`).

Variáveis opcionais: `CF_TURN_KEY_ID` e `CF_TURN_API_TOKEN` (TURN da Cloudflare), `YOUTUBE_API_KEY` (busca e playlist no DJ Squadz), `CF_ACCOUNT_ID` e `CF_AI_TOKEN` (pedido de música por voz).

## Testes

```
npm test
npm run test:ui   # precisa de: npm i --no-save puppeteer-core
```
