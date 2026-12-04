# Браузерный мессенджер / Browser messenger

Сетевые проверки / Transport checks (2026-11-18). На baseline `2139725`
[CI WSS и WebRTC](https://github.com/DevSecOpsina/gipny-i2p/actions/runs/43891713781)
прошёл по 11 acceptance checks, включая файл и восстановление после reload/остановки
хостинга. Это fixture, не физический телефон или TURN. Новые beta изменения
требуют своей проверки. / Baseline transport CI passed; public deployment,
physical phones, TURN and the final beta matrix remain separate gates.

## Русский

Веб-клиент — `ui/browser.html`: общий интерфейс, Rust WASM-ядро в Dedicated Worker,
client-only emissary и зашифрованный профиль в OPFS. Отдельный локальный
`gipny-web` и сопряжение с ним удалены. Сайт ведёт к `/app/browser.html`.
Pages workflow собирает этот WASM-клиент; факт публикации проверяется отдельно.

### Использование

Откройте HTTPS-страницу, создайте профиль с паролем, дождитесь I2P и обменяйтесь
карточками. Проверьте отпечатки по доверенному каналу. При наличии настоящего
WebAuthn PRF можно добавить passkey; пароль сохраняйте как способ восстановления.
Добавление PWA на главный экран зависит от браузера. После первого кэширования
оболочки сохранённая история доступна без сети. Очистка данных сайта и квоты
браузера могут удалить профиль. Для beta проектируется [перенос профиля через I2P](profile-transfer.md)
с финальным ОК/Отмена на источнике. Он пока не готов; прежний native export
не является полным переносом и не означает его наличие в WASM-клиенте.

### Требования к браузеру

Cromite153.0.8010.37 отдельно проверен на Linux: при штатной политике JIT WASM
недоступен в Window и Worker; с разрешением для origin минимальная compile
и загрузка клиента проходят. Это не Android-тест и не установленная причина
регрессии Honor. [Точные результаты](startup-performance.md). Удалять данные
сайта/OPFS ради диагностики нельзя. Проверка возможностей выполняется в Worker.

Нужны актуальные Chrome или Firefox либо Safari/iOS 16.4. Клиент проверяет
совместимость при загрузке и называет причину отказа. В Lockdown Mode WebAssembly
отключён: клиент не запускается. В приватном режиме нет постоянного приватного
хранилища (OPFS): профиль создать нельзя, откройте обычное окно.

#### WASM-многопоточность

Для параллельной проверки подписей RouterInfo через `wasm-bindgen-rayon` нужен Rust nightly:
стандартную библиотеку собирают заново с `-Z build-std=panic_abort,std` и включённой
целевой возможностью `+atomics`.

При запуске `init_threads` запрашивает пул только при наличии `SharedArrayBuffer`.
Для него нужен защищённый контекст с межсайтовой изоляцией (cross-origin isolation).
Установленное Isolated Web App (IWA) уже изолировано. При самостоятельном размещении
используйте HTTPS и отдавайте HTTP-заголовки
`Cross-Origin-Opener-Policy: same-origin` и `Cross-Origin-Embedder-Policy: require-corp`.
Обычный GitHub Pages эти заголовки не отдаёт: без `SharedArrayBuffer` роутер
не запускает пул и продолжает проверку в одном потоке без предупреждения.
Даже в изолированном контексте проверка остаётся однопоточной, пока пул не готов.

<a id="hosting-status"></a>
### Состояние размещения

Сервис не держит собственных серверов. GitHub Actions раз в шесть часов
публикует вместе с приложением подписанный снимок netDb. При холодном старте
WASM проверяет подпись Ed25519 одного из двух встроенных ключей, возраст
манифеста (до 24 часов, допустимое опережение 10 минут), SHA-256 архива,
количество и подписи записей. RouterInfo годны до 36 часов. Для связи с I2P
браузеру нужен доступный транспорт. [Публикация и ключи](browser-network-deployment.md)

В beta при восстановлении интернета открытый профиль повторно запрашивает
конфигурацию, если сеть не была настроена или запуск завершился ошибкой.
Если интернет вернулся ещё на экране входа, клиент выполняет эту проверку
после создания или разблокировки профиля, если страница видима.
Клиент также проверяет соединение, когда вкладка снова становится видимой или
браузер восстанавливает страницу из кэша истории (`pageshow` с `persisted`).
Для этих событий и `online` действует общий интервал в две секунды между
проверками. Скрытая вкладка пропускает их. После ухода со страницы и возврата
из кэша истории клиент перезагружается и снова запрашивает разблокировку.
Когда конфигурация появляется, клиент запускает I2P в том же профиле.
Успешная проверка прямого релея принятого контакта позволяет раньше повторить
отправку ожидающих сообщений и квитанций. Если в это время уже идёт отправка,
очередь запоминает сигнал до её завершения. При ошибке та же зашифрованная копия сообщения
становится доступна для повтора через две секунды. Статус доставки меняется
после подтверждения получателя.

На `875a318` восстановление очереди через WebRTC прошло с квитанцией и одной
копией в истории. На `b53459c` WSS превысил 300 секунд ожидания сообщения после
перезапуска, а тест WebRTC завершился на двустороннем звуке до проверки очереди.
[Прогон 875a318](https://github.com/DevSecOpsina/gipny-i2p/actions/runs/44312581501) · [Прогон b53459c](https://github.com/DevSecOpsina/gipny-i2p/actions/runs/44322195198).

Если сборщик получил меньше 16 пригодных записей или не смог подписать
манифест, Pages оставляет предыдущую версию сайта. После истечения 24 часов
холодный старт требует свежего манифеста.

### Самостоятельное приложение и роль хостинга

Браузер запускает само приложение: профиль, криптография, история и I2P-роутер
находятся на устройстве. GitHub Pages раздаёт код и обновления, но не принимает
сообщения, ключи или контакты. Аккаунт GitHub и сопряжение с телефоном не нужны.
Это отличается от веб-интерфейса к мессенджеру, работающему на сервере.

После установки Service Worker оболочка открывается без хостинга. Публичная
сетевая конфигурация сохраняется отдельно (до 64 КиБ). При недоступности хостинга,
включая 403/404/410/429/5xx, или некорректной новой конфигурации используется
последняя проверенная копия. Исчезновение репозитория не удаляет локальную настройку.
Повреждённый локальный кэш отвергается; корректная новая конфигурация заменяет
старую. Авторизация моста проверяется отдельно, транспорт не меняется молча.
Последний проверенный архив netDb хранится отдельно (до 4 МиБ); SHA-256,
подписи, network ID и свежесть RouterInfo проверяются при каждом запуске.
Кроме того, роутер сохраняет то, что узнал о сети за сессию: каждые 15 минут
работы emissary отдаёт найденные RouterInfo, и полный набор (до 2048 записей,
сначала самые свежие) пишется в отдельный публичный кэш тем же форматом архива.
Для подписанного снимка клиент может начать с достаточно свежего сохранённого
netDb. Для архива из кэша он получает и проверяет актуальный манифест.
В режиме с пином сначала проверяются локальный архив и сохранённые записи.

Для повторного сетевого запуска без хостинга нужны доступный транспорт, сеть I2P
и ещё свежие записи узлов. RouterInfo старше 36 часов не принимается: наличие
кэша не продлевает этот срок. Если кэш устарел, нужен доступный источник свежего
bootstrap и соответствующая конфигурация. Сохранённый живой netDb продлевает
тёплый старт, пока клиент регулярно работает (узлы переиздают свои записи), но
не заменяет первый bootstrap. Первый запуск, обновление приложения и доверие к загружаемому коду
остаются связаны с выбранным хостингом; обещание «вообще никаких зависимостей»
было бы неверным. Проверка запуска и переписки с остановленным сервером страницы
добавлена в CI; результат для новых исходников ещё не получен.

Поддерживаются личные сообщения, групповая рассылка и передача файлов частями
до 2 ГиБ. Вложения хранятся отдельно в зашифрованном OPFS, в пределах доступной
квоты сайта с резервом 64 МиБ. Профиль без байтов вложений ограничен 16 МиБ.
Предпросмотр и очистка метаданных в памяти ограничены 32 МиБ; ограничения и
подтверждения описаны в [передаче файлов](file-transfer.md). Нативная консоль,
DHT-узел, duress и аппаратная привязка ОС не перенесены.
WebRTC DataChannel — транспорт данных, не функция звонков.

### Одноразовые сообщения

В личном чате с принятым контактом кнопка ① открывает отдельное поле для текста до 16 КиБ в UTF-8. Текст не попадает в черновики, историю или резервную копию. Клиент шифрует его для одноразового ключа получателя и передаёт конверт частями. При первом открытии клиент забирает ключ и конверт из очереди в памяти до расшифрования. Даже два одновременных запроса могут получить текст только один раз. Если экран заблокировался во время открытия, приложение закрывает окно и отбрасывает результат.

Если получатель офлайн, отправитель держит зашифрованные части и ключ только в оперативной памяти. Когда личный терминал получателя доступен, отправитель проверяет ключ владельца и шифрует письмо для одноразового ключа получателя. Выход из профиля или перезапуск процесса очищает очередь этого устройства. Блокировка экрана сохраняет очередь, пока процесс жив. Идентификатор, срок и состояние доставки сохраняются отдельно, чтобы исключить повторное открытие и показать уведомление об истечении срока. Получатель может самостоятельно скопировать уже показанный текст.

### Хранение и граница доверия

Ключи личности, prekeys, ключи destination и ratchet принадлежат Rust-ядру.
JavaScript получает данные для отображения; пароль и результат WebAuthn PRF
также проходят через JS при разблокировке. Код origin и расширения браузера
входят в границу доверия: Worker не защищает от компрометации всего браузера.

Профиль использует Web Lock и эксклюзивные OPFS sync handles. Два слота содержат
XChaCha20-Poly1305 записи; Argon2id использует 64 МиБ, 3 итерации, 1 поток.
Полный подтверждённый record выбирается до проверки пароля. Изменение пароля
и логическое удаление обновляют оба live-слота; прежние внешние копии остаются.
Сбой записи останавливает профиль. Подготовленный ciphertext и ratchet сохраняются
до отправки, входящее состояние — до ACK. Шифротекст, принятый релеем
получателя, удаляется из профиля и повторно не отправляется; повтор — это новое
шифрование (см. [передачу файлов](file-transfer.md)). Это отдельный от SQLCipher механизм.

Выход из профиля и уход со страницы останавливают Worker и транспорт. При скрытии или заморозке страницы клиент закрывает переписку защитным экраном. Если браузер сохранил процесс, повторная проверка владельца возвращает в ту же сессию. Если процесс выгружен, требуется обычная разблокировка профиля.
В браузерах с Trusted Types клиент использует единую политику для URL скриптов
воркера роутера, QR-сканера и Service Worker. Она принимает только адреса с теми
же схемой, хостом и портом, что и у страницы. Это позволяет запускать воркеры
в IWA, где браузер требует `TrustedScriptURL`.

Service Worker кэширует оболочку, WASM и статические ресурсы, без профиля.
Worker-скрипт он тоже отдаёт из кэша везде, кроме WebKit (который отклоняет
module workers, отданные Service Worker), поэтому офлайн-перезагрузка снова
поднимает WASM-ядро. Отдельные кэши приложения хранят публичные настройки и проверенный netDb;
профили и байты переписки туда не попадают. Обновление ждёт закрытия старых окон.
Нет нативных `mlock`/`mprotect`, полного контроля JS GC и физического стирания SSD.
Диагностический журнал есть только в предварительных сборках. Он хранится в
памяти Worker и консоли DevTools. При блокировке копия сессии записывается в
IndexedDB `gipny-browser-log`: она не зашифрована и общая для всех профилей
сайта. В журнал попадают номера контактов, размеры и состояния, но не имена,
ключи, адреса I2P и текст. Очистка журнала удаляет и эту копию, как и удаление
профиля; стабильная сборка удаляет её при запуске. Не помещайте в отчёты
профиль, пароли, PRF, токены и текст переписки.

### Транспорт

`transport: "wss"` использует бинарный WSS до Rust-форвардера. `"webrtc"`
использует WSS для SDP и надёжный упорядоченный DataChannel для NTCP2-байтов.
RTCPeerConnection находится в Window; ограниченный MessagePort соединяет его
с Worker. Ключи мессенджера и NTCP2 не передаются мосту. Мост проверяет Host,
Origin, capability, подпись, сеть и свежесть RouterInfo и квоты. Цель — только
публичный IPv4 из allowlist на порту не ниже 1024 и не из списка сервисных портов
(`BLOCKED_NTCP2_PORTS` в `browser-router/src/ntcp2.rs`: исключения Java I2P плюс
прокси, СУБД, Redis, RDP/VNC, SIP, Bitcoin, Tor control и др.); тот же фильтр
применяют `prepare-netdb`, bootstrap и WASM-клиент. Один IP:port — до 4 подключений
подряд, затем одно в 15 с. Подпись RouterInfo сама по себе не делает адрес
допустимым: её может создать кто угодно.

Если в `browser-config.json` указан `transport`, клиент использует только этот
транспорт. Массив `"transports": ["raw", "webrtc", "wss"]` задаёт порядок
попыток. В обычной вкладке без Direct Sockets клиент пропустит `raw`.
Если для транспорта отсутствует адрес сервиса, клиент пропустит и его.
При отказе подключения или истечении срока ожидания клиент пробует следующий
транспорт в той же вкладке. Профиль остаётся открытым, сообщения сохраняются
в очереди. Передача начинается после аутентификации NTCP2 и построения
туннелей. Для всех вариантов действуют прежние настройки padding и два хопа
в каждом направлении. Параметры мостов и сроки попыток описаны в
[инструкции по развёртыванию](browser-network-deployment.md).

В режиме с форвардером WebRTC по умолчанию требует TURN и `iceTransportPolicy: "relay"`. Явный `all`
разрешает прямой ICE к транспортному мосту; прямого WebRTC между собеседниками нет.
ICE-кандидаты LAN/mDNS/IPv6 не используются текущей реализацией, поэтому браузеру
за NAT для `all` нужен STUN в `rtc_ice_servers` (или публичный адрес): оффер без
публичного кандидата отвергается. Answer моста содержит только его публичный
адрес. Исключение для частной сети разрешено только CI-конфигурацией со страницы
loopback.
Сигнализация WSS сама по себе может раскрывать IP мосту/CDN; relay-only ICE не
анонимизирует её. TURN знает IP клиента, время и объём. NTCP2 остаётся сквозным
между WASM-роутером и I2P-пиром. Нераспознаваемость трафика не доказана.

WSS-трафик к форвардеру дробится равномерными кадрами по 16 КиБ
(`[N: u16 BE][N байт][случайный padding до 16384]`): внешний наблюдатель видит
одинаковые размеры кадров, границы сообщений скрыты. Форвардер снимает padding
перед relay в TCP и пакетирует обратное направление; padding входит в его квоту.
Сам I2P — onion/garlic-сеть: форвардер видит только входного пира туннеля, не
конечную цель. Чтобы скрыть от форвардера и IP браузера, `forwarder_url` может
быть `.onion`-адресом (валидатор принимает `wss://….onion/stream`), а клиент —
Tor Browser: WSS пойдёт через Tor, и форвардер увидит точку выхода Tor, а не IP
клиента. Tor поверх I2P — дополнительный, не обязательный слой.

#### Tor в обычной вкладке

Для локальной сборки выполните из корня gipny
`scripts/stage-tor-assets.sh /path/to/i2phone/target/tor-pkg`. Укажите
`"transport": "tor"` в `browser-config.json` либо `"transports": ["raw", "tor"]`,
чтобы сначала попробовать Direct Sockets в установленном IWA. Для Tor достаточно
параметров снимка. Worker загружает Arti и Snowflake из `tor/`, когда доходит
до этого маршрута. Если файлы отсутствуют или запуск Tor не удался, клиент
сообщает `failed` и переходит к следующему явно указанному транспорту.

Arti входит в сеть Tor по WSS через публичный мост Snowflake. Выход Tor открывает
TCP-соединение с публичным IPv4 I2P-пира на разрешённом порту NTCP2 от 1024.
Мост видит IP браузера, время и объём трафика. Выход видит IP и порт I2P-пира
и время соединения. NTCP2 шифрует канал между браузерным роутером и пиром.
Содержимое сообщений доступно только собеседникам.

Первая цель — настольные Chromium и Firefox. Лимит памяти, учитываемой Arti, —
128 МиБ, одновременно допускается до 64 потоков вместе с открываемыми.
Холодный старт может занять несколько минут. На iOS этот маршрут пока не проверен.
[Подготовка файлов и конфигурации](browser-network-deployment.md#локальная-проверка-tor)

#### Прямой WebRTC к I2P-пиру

Для прямого подключения укажите в `browser-config.json` адрес NTCP2 из подписанного
RouterInfo и WebSocket для сигналинга этого же пира. Список принимает от 1 до 64
записей. Обычные поля снапшота обязательны. Например, транспортная часть конфига выглядит так.

```json
{
  "transport": "webrtc",
  "webrtc_peers": [
    { "ntcp2_address": "203.0.113.10:12345", "signaling_url": "wss://peer.example.org/signal" }
  ],
  "rtc_ice_servers": [{ "urls": "stun:stun.example.org:3478" }]
}
```

Замените адрес из примера на публичный IPv4 и порт пира, известного роутеру.
При наличии списка конфиг выбирает `webrtc-direct`. Это имя также можно указать
явно. Поля `forwarder_url` и `capability` несовместимы со списком.
`rtc_ice_policy` по умолчанию равен `all`, поэтому пир может узнать IP браузера.
За NAT обычно нужен STUN. Для политики `relay` укажите TURN с учётными данными.

На каждое совпадение адреса при исходящем подключении браузер открывает отдельный
WebSocket к точному `signaling_url`, без подпротокола и параметра `target`.
После сбора ICE браузер отправляет одно текстовое сообщение
`{"type":"offer","sdp":"…"}` и ждёт `{"type":"answer","sdp":"…"}` с кандидатами
пира. Trickle ICE не используется. После ответа WebSocket можно закрыть.
Пир принимает надёжный упорядоченный DataChannel с label и protocol
`gipny-ntcp2-v1` и передаёт бинарные сообщения до 16 КиБ включительно своему
входящему обработчику NTCP2 как непрерывный поток байтов. Обратное направление
использует тот же канал и тот же предел. Идентичность проверяет обычное
рукопожатие NTCP2. Для построения туннелей Emissary нужны доступные соседние
пиры и подходящие RouterInfo в netDb.

<a id="hosting-preparation"></a>
### Размещение

Сборка в GitHub Actions: `wasm-pack build --target web --release --locked` в
`browser-router`, затем `npm ci --prefix ui` и `npm run build:browser --prefix ui`.
Для подпапки задайте `VITE_BASE` (Pages: `/gipny-i2p/app/`). Публикуются файлы
`ui/browser-dist/`; стартовая страница — `browser.html`.

Хостинг: HTTPS, правильный MIME `.wasm`, CSP из HTML, отсутствие сторонних
скриптов; по возможности `nosniff`, `no-referrer`, `frame-ancestors 'none'`.
Не изменяйте политику хранения и сеть через сторонний Service Worker.
Рядом разместите некэшируемый `browser-config.json`:

```json
{
  "transport": "webrtc",
  "snapshot_url": "https://devsecopsina.github.io/gipny-i2p/app/snapshots/latest.json",
  "forwarder_url": "wss://bridge.example.org/rtc",
  "capability": "<43 base64url characters>",
  "rtc_ice_policy": "relay",
  "rtc_ice_servers": [{
    "urls": ["turns:turn.example.org:5349?transport=tcp"],
    "username": "<short-lived username>",
    "credential": "<short-lived TURN credential>"
  }]
}
```

Для WSS задайте `transport: "wss"`, путь `/stream` и уберите `rtc_*`.
Не размещайте TURN provider API key в этом файле: браузеру нужны временные
клиентские credentials. Файл публичный; capability не является паролем профиля
или защитой от клиента, уже знающего токен. Нужны серверные лимиты и политика доступа.
TURN-логин из этого файла фактически долговечен и известен всем, поэтому TURN
должен ретранслировать только к мосту: в coturn `allowed-peer-ip=<IP моста>` и
`denied-peer-ip` для всего остального (как минимум loopback, частных, CGNAT и
link-local диапазонов IPv4/IPv6), `no-multicast-peers`, `no-tcp-relay`; при частом
обновлении конфигурации — TURN REST (`use-auth-secret`) с коротким сроком.
Иначе это открытый relay. Прокси перед мостом должен пропускать WebSocket Ping
(мост шлёт его каждые 20 с); для `"webrtc"` мосту нужен `--rtc-public-ip` или
публичный `--rtc-bind` и открытый диапазон эфемерных UDP-портов.
Pages по умолчанию задаёт URL своего `app/snapshots/latest.json` и маршрут
`raw`. Собственный набор транспортов и URL задаётся полным JSON в публичной
переменной `GIPNY_BROWSER_CONFIG_JSON`. Для манифеста опустите `snapshot_sha256`.
Прежний URL архива требует пина из 64 hex-цифр. В обоих случаях нужен HTTPS
без credentials, query и fragment. [Формат и ротация ключей](browser-network-deployment.md)

<a id="validation-and-artifacts"></a>
### Проверки

`Browser router WASM` проверяет Rust-мост, WASM, границы UI, реальные NTCP2,
холодный старт, обмен двух независимых браузеров через WSS и через WebRTC,
вложения, PRF, блокировку, смену пароля и восстановление очереди/истории.
Прямой ICE на CI не доказывает работу TURN, CDN или телефона.
Перед живым NTCP2 job собирает свежий netDb роутером pinned i2pd (`collect-netdb`)
и подсаживает нативному пиру только записи моложе 36 ч (`browser-router/tests/netdb_seed.py`);
reseed остаётся запасным путём, снапшот холодного старта делается из того же набора.
До этого (2026-11-06…08) пир стартовал от одного reseed с устаревшими записями,
и шаг рукопожатий падал на данных, а не на коде.
Нужны отдельные проверки Chrome/Firefox/Safari, NAT, запрета UDP, TURN/TLS,
сна, смены Wi-Fi/mobile, переполнения очередей и ухода со страницы.
Движок Safari проверяется в CI: job `wasm` открывает собранный клиент в
Playwright WebKit на Linux (`ui/tests/webkit-smoke.mjs`, артефакт
`browser-webkit-smoke`): страница отдаётся без `browser-config.json`,
создаётся профиль, чаты должны открыться с уведомлением о
хостинге, профиль должен остаться после перезагрузки. Нужен persistent-контекст:
в эфемерном WebKit не даёт OPFS. Системный WebKitGTK 2.52 этот путь не выполняет
(нет OPFS sync access handles). Настоящий Safari и телефон CI не заменяет.
[Прежние результаты](archive/browser-validation-2026-11-01.md) относятся к старым SHA.

Живые ожидания доставки/квитанций в `browser-router/tests/run_messenger_ci.py`
отводят одну полную попытку по собственной модели кода: 90 с connect
(`browser-router/src/network.rs`) плюс два ответа relay по 60 с
(`ui/src/browser-core/networking/deadline.ts`). Квитанции и доставка ждут
`RECEIPT_WAIT` (две попытки + пауза повтора), 5 MiB-вложение — `FILE_SAVE_WAIT`
(RTO хвостовых частей + один повтор), а повторное точное шифрование после
разблокировки — `RESEND_WAIT` (три попытки). Опрос (`wait_for`) переживает
медленный CDP-ответ, потому что WASM-ядро делит main-поток страницы, и не
падает на одном пропущенном сэмпле; поллинг холодного старта
(`run_bootstrap_ci.py`) делает то же с CDP-таймаутом 60 с.

## English

The web client is `ui/browser.html`: shared UI, a Rust WASM Dedicated Worker,
client-only emissary and encrypted OPFS storage. The local `gipny-web` gateway
and pairing flow have been removed. Pages builds this client at `/app/browser.html`;
a passing deployment is separate from source implementation.

### Use and storage

Open the HTTPS page, create a password-protected profile, wait for I2P and exchange
cards. Compare fingerprints through a trusted channel. Enroll a passkey only
when WebAuthn provides an actual PRF secret; retain the password for recovery.
PWA installation depends on the browser. After shell caching, saved history is
available offline. Clearing site data or storage eviction can remove the profile;
the [I2P-only profile move](profile-transfer.md) is not implemented yet. Native export support
does not imply that this capability exists in the WASM client.

### Browser requirements

Current Chrome or Firefox, or Safari/iOS 16.4. The client checks
compatibility at load time and states the reason when it refuses. Lockdown Mode
disables WebAssembly: the client does not start. Private browsing has no persistent
private storage (OPFS): no profile can be created; use a normal window.

#### WASM multithreading

Parallel RouterInfo signature verification uses `wasm-bindgen-rayon`. The threaded
build requires nightly Rust: rebuild the standard library with `-Z build-std=panic_abort,std`
and the `+atomics` target feature enabled.

At startup, `init_threads` requests a pool only if `SharedArrayBuffer` is available.
This requires a secure, cross-origin-isolated context. An installed Isolated Web App
(IWA) already provides one. For self-hosting, use HTTPS and send the HTTP response headers
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.
Standard GitHub Pages hosting omits these headers: without `SharedArrayBuffer`, the
router skips the pool and continues verifying signatures serially without a warning.
Even in an isolated context, verification stays serial until the pool is ready.

### Hosting status

The service runs without its own servers. Every six hours GitHub Actions
publishes a signed netDb snapshot alongside the app. On a cold start, WASM
checks the Ed25519 signature against either embedded key, the manifest age
(up to 24 hours, with up to 10 minutes of forward clock skew), the archive
SHA-256, the record count and the individual peer signatures. RouterInfos
expire after 36 hours. Connecting to I2P requires an available browser transport.
[Publication and keys](browser-network-deployment.md)

When connectivity returns, the beta client checks for updated configuration if
the router was unconfigured or startup failed. If connectivity returns on the
sign-in screen, the client runs that check after profile creation or unlock.
A newly published configuration starts I2P in the open profile. A successful
probe of an accepted contact's direct relay can bring queued retries forward.
If a deposit is already in flight, the queue remembers the ping until that
attempt finishes. On failure the same ciphertext is eligible for retry after
two seconds. Delivery still requires the recipient's receipt.

On `875a318` WebRTC recovery produced a receipt and a single history entry.
On `b53459c` the WSS receiver timed out after 300 seconds waiting for the
queued message, and the WebRTC run stopped at the bidirectional audio check
before it could test recovery. [Run on 875a318](https://github.com/DevSecOpsina/gipny-i2p/actions/runs/44312581501) · [Run on b53459c](https://github.com/DevSecOpsina/gipny-i2p/actions/runs/44322195198).

If the collector returns fewer than 16 usable records or signing fails, Pages
keeps the previous deployment. After 24 hours cold starts require a fresh manifest.

### A standalone application and the hosting boundary

The browser runs the application itself: profile, cryptography, history and
I2P router are local. GitHub Pages serves code and updates without receiving
messages, keys or contacts. No GitHub account or phone pairing is needed.
This differs from a web interface controlling a messenger running on a server.

The installed Service Worker opens the shell without hosting. A separate cache
stores validated public network settings (64 KiB maximum), reused when hosting is
unavailable, including HTTP 403/404/410/429/5xx or an invalid replacement. Removing
the repository does not erase local settings. Corrupt local data is rejected;
valid new settings replace it. Bridge authorization is still checked separately,
without an implicit transport switch. Another cache holds the
last verified netDb archive (4 MiB maximum). Every read rechecks SHA-256, peer
signatures, network ID and RouterInfo freshness. The router also keeps what it
learned: every 15 minutes of uptime emissary hands over discovered RouterInfos,
and the full set (at most 2048, newest first) is written to a separate public
cache in the same archive format. In signed mode a sufficiently fresh learned
netDb can seed startup. Reading a published archive from cache requires a fresh,
verified manifest. In pinned mode startup checks the cached archive and saved records first.

Restarting online without the host requires an available transport, I2P and fresh
peer records. RouterInfos older than 36 hours are rejected; caching does not
extend their lifetime. An expired cache requires fresh bootstrap data and its
matching configuration. The saved live netDb keeps restarts warm while the
client runs regularly (routers republish their records), but does not replace
the first bootstrap. First launch, updates
and trust in downloaded code still involve the chosen host. The CI scenario now
stops the application server, restarts both clients and checks delivery; no new
runtime result is available yet.

Direct/group messaging and multipart files up to 2 GiB are implemented. Encrypted
OPFS attachments use available origin quota with a 64 MiB reserve; profile
metadata remains limited to 16 MiB. Previews and in-memory metadata cleaning
are limited to 32 MiB; see [file transfer](file-transfer.md) for boundaries and
validation status. Native agent commands, DHT, duress and OS hardware binding
are not browser features. WebRTC transport is
not audio/video calling.

Rust owns identity, prekeys, destination keys and ratchets. JS receives display
plaintext and temporarily handles passwords/PRF output. The hosting origin,
extensions and browser remain trusted; a Worker is not an isolation boundary
against a compromised browser. OPFS uses Web Locks and exclusive sync handles,
two XChaCha20-Poly1305 slots and Argon2id (64 MiB, 3 iterations, 1 lane).
Credential changes and logical deletion rewrite both live slots, not external
backups. Write ambiguity stops the profile. Ciphertext/outgoing ratchet are
flushed before network send; incoming state is flushed before ACK. Ciphertext
accepted by the recipient's relay leaves the profile and is never sent again;
a retry is a new encryption (see [file transfer](file-transfer.md)).

Signing out and leaving the page stop the Worker and transport. Hiding or freezing the page covers the chat with a locked screen. Authentication resumes the same session if the browser kept the process alive. A discarded process requires a fresh vault unlock. The Service Worker
caches the shell, WASM and static assets, excluding profiles. It also serves the
worker script from that cache everywhere except WebKit (which rejects module
workers served by a Service Worker), so an offline reload can start the WASM core
again. Separate app caches
hold public configuration and verified netDb; they never hold conversation data.
Updates wait for old windows to close. Browser memory lacks native
mlock/mprotect and physical-erasure guarantees. The diagnostic log exists in
prerelease builds only: Worker memory and the DevTools console, plus an
unencrypted IndexedDB copy (`gipny-browser-log`) of the last session written on
lock and shared by all profiles of the site. Lines name contact numbers, sizes
and states, never names, keys, I2P addresses or text. Clearing the log or
deleting a profile removes the copy; stable builds delete it at startup. Exclude
private data and tokens from evidence.

### Transport and hosting

`transport: "wss"` carries binary NTCP2 over WSS. `"webrtc"` uses authenticated
WSS SDP signaling and a reliable ordered DataChannel. RTCPeerConnection lives
in the Window; a bounded MessagePort connects it to the Worker. The Rust bridge
rechecks signed, fresh RouterInfos and allows only allowlisted public IPv4 NTCP2
targets on ports of at least 1024 outside `BLOCKED_NTCP2_PORTS`
(`browser-router/src/ntcp2.rs`: Java I2P exclusions plus proxies, databases,
Redis, RDP/VNC, SIP, Bitcoin, Tor control and similar), at most 4 dials in a burst
then one per 15 seconds per IP:port, with Host/Origin/capability, time, byte and
connection limits. A valid signature alone proves nothing about a target, since
anyone can sign a RouterInfo. `prepare-netdb`, bootstrap and the WASM dialer apply
the same port policy. The client tries only the carriers explicitly selected by the deployment, in the configured order.

Forwarded WebRTC defaults to TURN with `iceTransportPolicy: "relay"`. Explicit `all`
allows direct ICE to the bridge, never to a chat contact. This implementation
filters LAN/mDNS/IPv6 candidates, so a browser behind NAT needs STUN in
`rtc_ice_servers` (or a public address) for `all`; offers without a public
candidate are rejected. The bridge answer advertises only its public address.
Private fixtures require a loopback page.
Relay-only ICE does not hide signaling metadata from the WSS endpoint/CDN.
TURN observes client IP, timing and volume. NTCP2 remains encrypted end to end
between the browser router and I2P peer; traffic indistinguishability is unproven.

For a local Tor build, run `scripts/stage-tor-assets.sh /path/to/i2phone/target/tor-pkg`
from the gipny repository root. Set `"transport": "tor"` in `browser-config.json`,
or use `"transports": ["raw", "tor"]` to try Direct Sockets first in an installed
IWA. Tor requires only the snapshot settings. The router worker loads Arti and
Snowflake from `tor/` when the Tor attempt starts. Missing assets or a bootstrap
failure produce a `failed` carrier event. Only the configured order controls retries.

Arti reaches Tor through a public Snowflake WSS bridge. The bridge sees the
browser IP, timing and traffic volume. The exit connects to the public IPv4
address and permitted NTCP2 port (1024 or higher) from the I2P peer’s RouterInfo
and observes connection timing. NTCP2 encrypts the link from the browser router
to that peer. Messages remain end-to-end encrypted between correspondents.

Desktop Chromium and Firefox are the initial targets. Arti’s memory accounting
limit is 128 MiB. Up to 64 streams may be open or opening at once. Cold startup
can take several minutes. The Tor carrier has yet to be validated on iOS.

For direct WebRTC, set `transport` to `webrtc` or `webrtc-direct` and supply
`webrtc_peers` as shown above. Each entry maps an IPv4 NTCP2 address from a
RouterInfo to that router's signaling WebSocket. Direct mode defaults to ICE
policy `all`. Each dial opens one WebSocket without a subprotocol, exchanges one
JSON offer and answer containing the gathered candidates, then closes signaling.
The remote router must accept the ordered, reliable `gipny-ntcp2-v1` channel
(label and protocol) and feed its NTCP2 responder binary chunks of up to 16 KiB.
Emissary still selects peers from its netDb and authenticates them with NTCP2.

Local builds/tests are authorized; final verification runs in GitHub Actions: generate WASM with `wasm-pack build --target web
--release --locked`, then `npm ci --prefix ui` and `npm run build:browser --prefix ui`.
Set `VITE_BASE` for a subpath. Serve `ui/browser-dist/` over HTTPS with the
provided CSP and WASM MIME type; start at `browser.html`.
Use the JSON schema above beside that page with `Cache-Control: no-store`.
For WSS choose `/stream` and omit `rtc_*`; forwarded WebRTC uses `/rtc`. TURN credentials
must be short-lived client credentials, never provider API keys. The config is
public; its capability is neither a profile password nor protection against
an informed malicious client. TURN credentials published here are effectively
long-lived and world-readable, so TURN must relay only to the bridge: in coturn,
`allowed-peer-ip=<bridge IP>` and `denied-peer-ip` for everything else (at least
loopback, private, CGNAT and link-local IPv4/IPv6), `no-multicast-peers`,
`no-tcp-relay`; with frequently refreshed configuration prefer TURN REST
(`use-auth-secret`) with short lifetimes. Otherwise it is an open relay. Proxies
in front of the bridge must pass WebSocket pings (sent every 20 seconds); WebRTC
requires `--rtc-public-ip` or a public `--rtc-bind` and an open ephemeral UDP range.

Pages defaults to its own `app/snapshots/latest.json` and the `raw` route.
Supply a complete public `GIPNY_BROWSER_CONFIG_JSON` to override the transports
or source. Omit `snapshot_sha256` for the manifest. A legacy archive URL requires
a 64-hex-digit pin. Both public URL forms require HTTPS without credentials,
query or fragment. [Manifest format and key rotation](browser-network-deployment.md)

### Validation

The workflow covers bridge boundaries, WASM/UI, NTCP2, cold starts, two-browser
WSS/WebRTC messaging, attachments, PRF, locking and profile/outbox recovery.
CI direct ICE is not TURN/CDN/physical-mobile validation. Before the live NTCP2
step the job collects a fresh netDb with the pinned router (`collect-netdb`) and
seeds the native peer only with records younger than 36 h (`browser-router/tests/netdb_seed.py`);
reseed stays the fallback and the cold-start snapshot is made from the same set.
Until then (2026-11-06…08) the peer started from one stale reseed and the handshake
step failed on data, not code. Chrome/Firefox/Safari,
NAT, blocked UDP, TURN/TLS, sleep, network changes, bounded queues and lifecycle
need explicit results. The Safari engine is checked in CI: the `wasm` job opens
the built client in Playwright WebKit on Linux (`ui/tests/webkit-smoke.mjs`,
artifact `browser-webkit-smoke`): the page is served without `browser-config.json`,
a profile is created, the chats must open with the
hosting notice and the profile must survive a reload. It needs a persistent
context; WebKit has no OPFS in an ephemeral one. The system WebKitGTK 2.52 does
not run this path (no OPFS sync access handles). CI does not replace real Safari
or a phone.
[Historical evidence](archive/browser-validation-2026-11-01.md)
does not validate these new changes.

Live delivery/receipt waits in `browser-router/tests/run_messenger_ci.py` budget
one full attempt by the code's own model: a 90 s connect
(`browser-router/src/network.rs`) plus two 60 s relay answers
(`ui/src/browser-core/networking/deadline.ts`). Receipts and delivery use
`RECEIPT_WAIT` (two attempts + retry delay), the 5 MiB attachment uses
`FILE_SAVE_WAIT` (tail-part fileRto + one resend), and the post-unblock
exact-ciphertext retry uses `RESEND_WAIT` (three attempts). Polling tolerates a
slow CDP reply — the WASM core shares the page's main thread — instead of
failing on one missed sample; the cold-start poll in `run_bootstrap_ci.py` does
the same with a 60 s CDP timeout.

Кнопка **i2phone** внизу списка чатов открывает панель телефона. При первом
входе импортируйте карточку i2phone. Вкладка Dialpad служит для звонков,
SMS — для отправки на мобильный номер в международном формате. Кнопка «−»
сворачивает панель на время переписки и сохраняет звонок. Закрытие панели
или блокировка мессенджера отключает телефон. Панель загружается со страницы
проекта `https://gluckdev.github.io/i2phone/` при открытии.

## Если браузер не запускает WebAssembly

Ядро работает в Worker и требует WebAssembly. Когда браузер его не
предоставляет, приложение показывает причину (`WASM_API_UNAVAILABLE` или
`WASM_INIT_FAILED`) и что проверить. Это настройка браузера, а не профиля:
данные и OPFS не нужно удалять.

- **Cromite и Bromite** (в том числе на Honor): откройте сведения о сайте
  (замок в адресной строке) → **Разрешения** → **JavaScript JIT** →
  **«Разрешить JIT и WebAssembly»**. Либо добавьте `devsecopsina.github.io` в
  **Настройки → Настройки сайтов → JavaScript JIT**. В Cromite 153 значение
  `JAVASCRIPT_JIT` по умолчанию — `BLOCK`, и WebAssembly выключен вместе с
  ним. Если переключатель не действует, включите `chrome://flags/#site-per-process`
  и `chrome://flags/#strict-origin-isolation`, затем перезапустите браузер.
- **Chrome и Chromium**: WebAssembly включён по умолчанию. Если его нет,
  страница открыта во встроенном браузере или WebView либо политика
  устройства запретила JIT. Откройте адрес в обычном окне Chrome и проверьте
  версию на `chrome://version`.
- **Safari**: отключите Lockdown Mode для сайта или используйте браузер с
  поддержкой WebAssembly.

После изменения закройте все окна приложения и откройте страницу заново:
service worker активирует новую оболочку только после закрытия старых окон.
