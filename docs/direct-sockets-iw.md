# Безмостовый browser-I2P транспорт: raw-сокеты в браузере (без forwarder)

Статус: **план** (реализация не начата). Владелец: браузерный I2P-роутер
(`browser-router/`), общий для `gipny-i2p` (мессенджер) и `i2phone` (софтфон).
Ревью: big-pickle (free), 2026-12-01.

## 1. Цель

Убрать удалённый forwarder/bridge (`gipny-forwarder` / `i2phone-forwarder`),
через который сейчас WASM-роутер гоняет NTCP2-байты по WSS/WebRTC. Вместо
этого роутер сам открывает **raw TCP** к NTCP2-пирам I2P.

Точная формулировка доступности: raw-сокеты в браузере существуют **только**
в двух формах — (а) Direct Sockets в Chromium Isolated Web App, (б) нативный
companion через native messaging (все браузеры). В **стабильных** Firefox и
Safari raw TCP/UDP из WebExtension недоступен (`browser.sockets.*` — это
libdweb-эксперимент Nightly/DevEdition, в релизе его нет). Т.е. «без моста»
технически достижимо, но это уже не «простая страница», а IWA или
расширение+нативный companion. Удалённого relay/signalling в цепочке нет;
локальный companion — это локальный сокет-прокси, а не удалённый мост.

## 2. Что меняется (текущая карта)

| Слой | Файл | Сейчас | Станет |
|---|---|---|---|
| Сокетный слой роутера | `browser-router/src/socket.rs` | `TransportSocket` = `Ws` \| `Rtc`, `create_ws_socket`/`create_rtc_socket`, `BrowserTcpStream` | + `Raw`, `create_raw_socket` (TCP), опц. `UDPSocket` |
| Коннект/дедлайны | `browser-router/src/network.rs` | 90 s connect, StreamPermit | без изменений логики, новый бэкенд + socket cap |
| JS-глюк окна/воркера | `ui/src/browser-core/networking/rtc-transport.ts`, `worker.ts`, `client.ts` | WebRTC `MessagePort` + `signal: WebSocket` | новый `raw-sockets.ts` (сокет → byte streams) |
| Конфиг | `ui/src/browser-core/networking/config.ts`, `scripts/prepare-browser-config.py` | `transport: wss\|webrtc`, обязательны `forwarder_url`+`capability` | + `transport: raw`, `forwarder_url`/`capability` опциональны при `raw` |
| Упаковка | `ui/vite.browser.config.ts`, `browser.webmanifest` | обычная PWA | IWA (Chromium) / native companion (Firefox, Safari) |
| i2phone | сборка роутера в i2phone (`build_browser_router.py`) | строит router с патчами, конфиг-карта | наследует `raw`, своя упаковка |

## 3. Raw-сокеты по браузерам (названия разные, суть одна)

| Браузер | Механизм | Реальная доступность |
|---|---|---|
| Chrome/Chromium (ChromeOS, enterprise, dev-mode) | **Direct Sockets** в Isolated Web App | `TCPSocket`, `UDPSocket`, `TCPServerSocket` из `Window`/`DedicatedWorker` |
| Firefox | **native messaging** companion (не `browser.sockets.*`) | нативный host + `runtime.Port` |
| Safari | **Safari Web Extension MV3 + native messaging** | `SafariWebExtensionHandler.beginRequest(with:)` + companion macOS/iOS app |
| Все три разом | **расширение + native messaging** (Socketify-паттерн) | один companion-binary, инжект API в страницу |

Примечания:
- `browser.sockets.tcp/.udp/.tcpServer` — libdweb-эксперимент (pref
  `libdweb.tcp.*`/`libdweb.udp.*`), в стабильном Firefox **нет**. Для Firefox
  путь — только native messaging.
- Safari native messaging доступен только из background/extension page, **не** из
  контент-скрипта; для доступа со страницы нужен `externally_connectable`,
  который не совместим с `isolated-app://` origin IWA → UI держать в extension page.
- WebTransport (HTTP/3/QUIC) есть везде (Chrome 97+, Firefox 114+, Safari 26.4+),
  но это client→server к HTTP/3-серверу, а не raw сокет к произвольному хосту —
  т.е. всё ещё «мост». Для «без моста» не подходит.

### 3.1 Direct Sockets (Chromium IWA) — детали

- `new TCPSocket(remoteAddress, remotePort, options)` → `await socket.opened` →
  `{ readable, writable }` (Streams API); `socket.close()`; `closed`.
- Опции TCP: `noDelay` (TCP_NODELAY), `keepAliveDelay` (≥1000), `sendBufferSize`,
  `receiveBufferSize`, `dnsQueryType`.
- Гейт двойной: `permissions_policy` **в манифесте** и **Permissions-Policy header
  Web Bundle**; иначе `NotAllowedError`:
  ```json
  {
    "permissions_policy": {
      "direct-sockets": ["self"],
      "cross-origin-isolated": ["self"]
    }
  }
  ```
  Приватные/loopback адреса: `local-network` / `loopback-network` (Chrome 151+,
  заменили `direct-sockets-private`). Для публичных I2P-пиров не нужны; `TCPServerSocket`
  не запрашивать (outbound-only).
- `Exposed=(Window,DedicatedWorker)`, `SecureContext`, `IsolatedContext`.
- IWA на десктопе — dev-mode (`#enable-isolated-web-app-dev-mode`) / enterprise
  policy; «нативно как обычный сайт» на всех Chromium — нет.

## 4. Шаги реализации

### Шаг A — Rust: транспорт `raw` (`browser-router/src/socket.rs`)

1. Вынести настройку транспорта из `configure_forwarder_authenticated` (сейчас
   вызывается безусловно, `socket.rs`): для `raw` forwarder/capability не нужны.
2. Расширить проверку транспорта (`socket.rs:84` `"wss" | "webrtc"`) значением `"raw"`.
3. Добавить `TransportSocket::Raw` + wasm-bindgen `create_raw_socket(endpoint)`
   (по образцу `create_rtc_socket`, `socket.rs:101`). Endpoint = `host:port`.
4. `BrowserTcpStream`: **`read_exact` + reassembly** (границы chunk'ов в
   `TCPSocket.readable` произвольные; кадр NTCP2 ≤ 65537), write, лимит кадра,
   half-close эмуляция termination block (Direct Sockets не имеет `shutdown(Write)`).
5. Backpressure: `SEND_BUDGET` (`rtc-transport.ts:8`) + внутренняя очередь
   `WritableStream`; `noDelay: true`; отдельный cap активных сокетов (StreamPermit
   только на connect).
6. Zeroization ephemeral ключей, RST/молчание на AEAD-failure, backoff по IP/peer.
7. (Этап 2) `UDPSocket` для SSU2; NTCP2 достаточно для первой версии.

### Шаг B — JS-глюк (`ui/src/browser-core/networking/`)

1. `raw-sockets.ts`: фасад с двумя реализациями — `TCPSocket` (IWA) и
   native-messaging `runtime.Port` (Firefox/Safari) — общий интерфейс
   `openTcp(host, port) -> { readable, writable }`, передача byte-стримов воркеру
   через `MessagePort` **transferring ArrayBuffer** (не structured clone).
2. `worker.ts`: зарегистрировать `create_raw_socket` (аналог `create_rtc_socket`,
   `worker.ts:11`).
3. `client.ts`: ветка `transport === 'raw'` — не создавать RTC bridge.

### Шаг C — конфиг

1. `config.ts`: при `transport === 'raw'` сделать `forwarder_url`/`capability`
   **опциональными**; обязательны `snapshot_url` + `snapshot_sha256` (статический
   netDb по HTTPS — файл, а не мост) и reseed.
2. `scripts/prepare-browser-config.py`: разрешить `transport=raw`, снять
   обязательность `forwarder_url` для этого режима.

### Шаг D — bootstrap/reseed и гейты I2P без моста

1. **Identity персистентна**: router identity + NTCP2 static key/IV хранить в
   OPFS/IndexedDB (как vault). Ротация на каждый reload ломает кэшированные RI
   и репутацию.
2. **Outbound-only RouterInfo**: публиковать адрес `NTCP2` вида `s=<key>, v=2`
   **без** `host`/`port`/`i` (иначе часть пиров отклонит msg3). RI держать < 4 KiB
   (Java limit).
3. **Публикация RI** на floodfill (DatabaseStore) до tunnel build; gate «ready» =
   опубликован + N активных пиров + построенные тоннели.
4. **Свежесть netDb**: floodfills expiry ~1 ч; для bootstrap-пиров снапшот старше
   часа не годится.
5. **Clock skew**: сверить время по HTTPS `Date`; обе стороны проверяют `tsA/tsB`
   + replay-кэш.
6. **Фильтр адресов из RI**: только публичные IP literal (не link-local/ULA/
   mapped/private) — защита от SSRF через отравленный снапшот; `host` не
   резолвить без политики. Учесть caps `R/U`, `4/6`.
7. **Fallback**: в корпоративных/443-only сетях исходящий TCP на произвольных
   портах режется — сохранить fallback на WSS/WebTransport:443 (bridge), с явным
   выбором threat model.

### Шаг E — упаковка по браузерам

1. **Chromium**: IWA — `permissions_policy` + Permissions-Policy header Web Bundle,
   cross-origin isolation (COOP/COEP даёт сама IWA), строгий CSP (уже есть
   `wasm-unsafe-eval`), подписанный `.swbn` (`gen-bundle`+`sign-bundle`, ключ IWA),
   хостинг на Pages. Dev-mode install.
2. **Firefox**: native messaging companion + MV2/MV3 расширение (без
   `browser.sockets.*`), `runtime.Port`.
3. **Safari**: MV3 Web Extension + companion (Swift) через
   `SafariWebExtensionHandler.beginRequest(with:)`; native messaging только из
   background; UI в extension page.
4. **Унифицированно**: native-messaging companion + по манифесту на браузер.

### Шаг F — i2phone

1. i2phone собирает тот же router своим `build_browser_router.py` → `raw` приедет
   после Шага A.
2. Своя упаковка i2phone UI (IWA/extension/native), конфиг `snapshot_url` +
   `snapshot_sha256` вместо `forwarder_url` на карте; отдельный identity/key.

### Шаг G — верификация/CI

1. Юнит: `cargo test` ветки `raw` (mock сокета, reassembly, stale RI, clock skew,
   private-IP filter, IPv6, backpressure); JS-тесты `raw-sockets.ts`.
2. Dev-mode IWA smoke в Chrome (`chrome://web-app-internals` +
   `#enable-isolated-web-app-dev-mode`): NTCP2 handshake к публичному пиру.
3. Ограничение: headless raw-сокеты в обычном CI недоступны → живой проверки в
   `browser-router.yml` нет, отдельный ручной smoke на браузер.

## 5. Риски и открытые вопросы

- **Прямой TCP меняет приватность**: peer'ам виден реальный IP и список I2P-пиров
  (bridge раньше это скрывал). Нужна явная threat model и опция fallback.
- **Egress-политики**: корпоративные/443-only сети режут исходящие порты — fallback
  на WSS/WebTransport обязателен.
- **IWA доступность** в основном ChromeOS/enterprise/dev-mode; не «обычный сайт».
- **Firefox/Safari** — только native companion (расширение + подписанное нативное
  приложение), не чистая страница.
- **Подпись**: IWA-ключ (Chromium) + developer-подпись/notarization (Safari/Firefox).
- **Enterprise policy** `DefaultDirectSocketsSetting` может запретить API.

## 6. Документация (обновить по завершении)

- `docs/browser-network-deployment.md` — раздел «Raw-сокеты / без моста».
- `docs/browser-messenger.md`, `docs/platform-support.md` — транспорт и floor.
- `.github/workflows/README.md` — пределы проверки (нет live raw-сокетов в CI).
- `i2phone/docs/server-deployment.md` — без forwarder, раздача IWA/extension/native.

## 7. Порядок работ

1. Шаг A+B+C+D (Rust + JS `raw` + конфиг + гейты + fallback) с юнит-тестами.
2. Шаг E1 (IWA Chromium) + dev-mode smoke — PoC.
3. Шаг E2/E3 (Firefox/Safari companion) + ручной smoke.
4. Шаг F (i2phone).
5. Документация (Шаг 6) — финальный коммит.
