# Разработка

Как запустить панель на своём компьютере, увидеть правки в браузере и проверить их перед коммитом. Для установки на сервер есть [отдельная инструкция](install.md).

## Подготовка

Нужны Linux, Google Chrome для тестов интерфейса и Node.js версии из файла `.nvmrc`. С [nvm](https://github.com/nvm-sh/nvm) в корне репозитория:

```bash
nvm install
npm ci
```

## Локальная панель

```bash
npm run dev
```

Откройте <http://127.0.0.1:18080>. Пароль при первом запуске — `openflux-dev`, его можно сменить в настройках панели. Остановка — `Ctrl+C`.

- Правки в `web/` видны в открытой странице сразу.
- Правки в `server/` и `shared/` компилируются, после чего сервер перезапускается сам. Ошибки компиляции выводятся в терминал.
- После `npm ci` или `npm install` перезапустите панель.

Панель доступна только с этого компьютера. Она занимает порты 18080 (интерфейс) и 18081 (сервер).

Подготовка L3 и запуск нод зависят от служб, которые ставит установщик. Такие изменения проверяйте на устройстве с установленной панелью.

### Данные

База, пароль и движки хранятся вне репозитория, в `~/.local/share/openflux-panel-dev`, и сохраняются между запусками. Другой каталог можно задать переменной `PANEL_STATE_ROOT`. Не указывайте в ней данные рабочей панели.

Чтобы начать с чистого листа, остановите панель и удалите каталог:

```bash
rm -r ~/.local/share/openflux-panel-dev
```

### Автозапуск

Чтобы панель запускалась при входе в систему, создайте службу пользователя systemd. Выполните в корне репозитория (нужен nvm в `~/.nvm`):

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/openflux-panel-dev.service <<EOT
[Unit]
Description=OpenFlux Panel for development (http://127.0.0.1:18080)

[Service]
WorkingDirectory=$PWD
# nvm-exec takes the Node version from .nvmrc of the repository.
ExecStart=%h/.nvm/nvm-exec node tools/dev.mjs
KillMode=mixed
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOT
systemctl --user daemon-reload
systemctl --user enable --now openflux-panel-dev
```

| Действие | Команда |
| --- | --- |
| Состояние | `systemctl --user status openflux-panel-dev` |
| Логи и ошибки компиляции | `journalctl --user -u openflux-panel-dev -f` |
| Перезапуск | `systemctl --user restart openflux-panel-dev` |
| Остановка | `systemctl --user stop openflux-panel-dev` |
| Отключение автозапуска | `systemctl --user disable --now openflux-panel-dev` |

Служба и `npm run dev` используют одни и те же порты и данные. Перед ручным запуском остановите службу.

Остановите панель и перед упаковкой выпуска (`npm run package`, `npm run release:prepare`): упаковка удаляет каталог `dist/`, из которого работает сервер.

## Проверки перед коммитом

Те же проверки выполняет CI:

```bash
npm run check         # типы
npm run lint          # ESLint
npm run format:check  # Prettier; исправить: npm run format
npm run guide:check   # ссылки и скриншоты справки
npm test              # тесты сервера
npm run build         # сборка, нужна для тестов интерфейса
npm run test:ui       # тесты интерфейса в Chrome
```

CI также запускает `python3 tools/test-release.py` и `python3 tools/test-recovery-drill.py`: они проверяют выпуск и восстановление из копии.

Тесты интерфейса открывают собранную панель из `dist/` на порту 18083, поэтому после правок сначала выполните `npm run build`. Локальную панель останавливать не нужно. Один файл тестов запускается быстрее:

```bash
npx playwright test web/tests/setup.spec.ts
```

По умолчанию тесты идут по одному. При большом числе параллельных процессов (`--workers`) часть тестов может упасть: сервер ограничивает частоту попыток входа.

Если Chrome установлен не в `/usr/bin/google-chrome`, укажите путь в переменной `CHROME_PATH`.

## Справка

Справка в панели и на GitHub собирается из одних и тех же файлов. При сборке в панель попадают `docs/guide` и справочник — остальные файлы из `docs`, кроме этого. Поэтому справка открывается без интернета и соответствует установленной версии.

- Ссылайтесь на другие страницы относительным путём, например `../install.md#обновление-панели`. В панели такая ссылка откроет страницу справки.
- Новую страницу добавьте в оглавление `docs/guide/README.md`.
- Картинки храните в `docs/guide/images`.

`npm run guide:check` сообщит о ссылке на несуществующую страницу или заголовок, о ссылке на документацию в GitHub и о странице, которой нет в оглавлении.

## Скриншоты справки

После любой правки в `web/src` проверка `npm run guide:check` сообщит, что справка устарела. Переснимите скриншоты:

```bash
npm run guide
```

Команда собирает панель, делает снимки по сценарию `web/screenshots/guide.spec.ts` и обновляет ссылки на них в `docs/guide`. Просмотрите изменившиеся картинки через `git diff --stat`. Если на экране ничего не менялось, а файл отличается, это шум сглаживания: такой файл можно вернуть командой `git checkout -- ПУТЬ`. Файл `docs/guide/images/ui.sha256` добавьте в коммит.

## Где что лежит

| Каталог | Что там |
| --- | --- |
| `web/src` | интерфейс на Vue и Vuetify |
| `web/tests`, `web/screenshots` | тесты интерфейса и сценарий скриншотов |
| `server` | сервер на Fastify, тесты в `server/tests` |
| `shared` | типы и функции, общие для сервера и интерфейса |
| `installer`, `install.sh` | установка на устройство |
| `tools` | сборка, выпуск, локальная панель |
| `docs` | справка: руководство в `docs/guide` и справочник, видны и в самой панели |
