# 🍿 Watch Together

Совместный просмотр YouTube по ссылке. Создаёшь комнату → кидаешь ссылку друзьям → вставляешь видео, и плей/пауза/перемотка синхронизируются у всех.

## Запуск
```
npm install
npm start   # http://localhost:3000
```
Чтобы друзья зашли — задеплой на любой хостинг с Node.js (Render, Railway, Fly.io, Cloud Run) или пробрось порт через `cloudflared tunnel --url http://localhost:3000`.

## Как работает
Node + WebSocket (`ws`) хранят состояние комнаты (видео, пауза, время); клиент использует YouTube IFrame API. Без базы данных и аккаунтов.
