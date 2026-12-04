# План: сетевые решения из i2phone в веб-клиент gipny

Дата: 2026-12-04. См. также [разбор webtor-rs, faunator, nostra и axon-i2p](2026-12-04-reference-harvest.md). Основа: инвентаризация `i2phone` (ветки `main`, `feat/browser-yggdrasil`, `beta/speaker-peaks-0.1.13`) против `gipny-i2pd`.

## Уже есть в gipny (переносить не нужно)

| Решение | Где в gipny |
|---|---|
| WSS-форвардер, шифротекст NTCP2 через WebSocket | `browser-router/forwarder/` (`lib.rs`, `wss_frame.rs`; фиксированные кадры 16 КиБ с заполнением, `0949b83`) |
| WebRTC direct и WebRTC через форвардер | `ui/src/browser-core/networking/rtc-transport.ts`, `browser-router/src/network.rs` (`8ea3e12`) |
| Direct Sockets (IWA) | `networking/raw-sockets.ts`, `scripts/build-iwa.sh` (`fafd5b9`) |
| Офлайн-оболочка PWA | `ui/vite.browser.config.ts`, `browser-sw.js` |

## Сознательно не переносится

- **Yggdrasil** (`ygg-wasm`, списки пиров, `local-peer-sockets.js`): удалён решением владельца 2026-11-06 («только I2P»); в браузерном gipny его не было. Возврат потребует нового решения владельца.
- **Гибридные патчи роутера** (`hybrid-*.patch`, около 108 КБ): написаны под закреплённый Emissary i2phone и его телефонный адрес, к ревизии gipny не применяются.
- **Патчи настройки роутера** (`one-hop`, `idle-streams` и др.): телефонные; однохоповые туннели противоречат политике двух хопов клиента.

## Бригада и задачи

| ID | Что | Размер | Исполнитель | Зависит от |
|---|---|---|---|---|
| N1 | Упорядоченный fallback транспортов: `transports: [...]`, автоопределение `TCPSocket`, переход к следующему при отказе, событие статуса на каждый носитель | средний | Codex | — |
| N2 | Политика Trusted Types для URL воркеров и service worker (нужна в IWA) | малый | Codex | — |
| N3 | Возобновление соединения по `visibilitychange` и `pageshow` | малый | Codex (вместе с N2) | — |
| N4 | Статусы носителей, сторож движка, уведомление «нет Direct Sockets или bootstrap» в интерфейсе | малый | Codex | N1 |
| N5 | Подписанный снимок netDb (Ed25519-sidecar) и плановый публикатор | средний | Codex | N1 |
| N6-spike | Проверка выполнимости Tor/Snowflake: измерения i2phone, политика выходов, память iOS, воспроизводимость сборки, лицензии | исследование | agy (Gemini, только чтение) | — |
| N6a | Сборка Arti-WASM и Snowflake-WSS моста в CI с лицензиями и хешами | большой | Codex | N6-spike (GO) |
| N6b | Tor-воркер и адаптер сокетов поверх `gipnyRawSocket`, новый транспорт `tor` | большой | Codex | N1, N6a |
| N6c | Документация, исключение из precache, проверка на iOS Safari/Firefox | средний | Codex + Claude | N6b |
| N7 | Исправить `docs/direct-sockets-iw.md` («план, не начато» при готовом коде) | малый | Codex (в задаче N2+N3) | — |
| R | Независимое ревью каждого диффа и аудит документов (T17) | — | agy (только чтение) | каждая волна |
| A | Приёмка: тесты, `git apply`, коммиты; живые проверки в CI только по указанию владельца | — | Claude | — |

Порядок: волна 1 — N1, N2+N3(+N7), N6-spike параллельно; волна 2 — N4, N5, при GO в N6-spike — N6a; волна 3 — N6b, N6c.

## Риски

- CSP `ui/browser.html`: `connect-src https: wss:` и `script-src 'wasm-unsafe-eval'` уже допускают `wss://snowflake.torproject.net` и WASM; воркер Tor должен быть same-origin (`worker-src 'self'`).
- iOS Safari: нет Direct Sockets, Tor был бы единственным безмостовым путём; Arti ограничен 128 МБ, холодная загрузка каталога занимала минуты, фоновые вкладки замедляют таймеры.
- Выходы Tor могут блокировать нестандартные порты NTCP2; проверяется в N6-spike по данным `i2phone`.
- Лицензии: Arti/tor-js и Snowflake (MIT, Apache-2.0, BSD-3), один crate MPL-2.0, около 280 файлов лицензий должны поставляться вместе с ассетами; совместимость с GPL-3.0-only проверяется в N6-spike. Права на код `i2phone` подтвердить перед копированием.
- Тяжёлые ассеты (около 16 МБ) не входят в precache service worker; загружаются лениво.

## Приёмка

- `cd ui && npx tsc --noEmit && npm test`; Rust-тесты `browser-router` для изменений в роутере.
- Для fallback: тесты автомата переключения на фейковых носителях; живая проверка на сети только по указанию владельца.
- Документация обновляется в том же пуше (`docs/browser-network-deployment.md`, `docs/browser-messenger.md`).
