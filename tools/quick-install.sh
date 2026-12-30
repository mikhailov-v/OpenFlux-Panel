#!/bin/bash
# tools/make-installer.sh appends the verified panel release and the call to main.
set -euo pipefail
set +x
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

fail() { echo "$*" >&2; exit 1; }

check_port() {
  # perl-base is available on Debian before the installer adds Python and iproute2.
  perl -MSocket -e '
    socket(my $sock, AF_INET, SOCK_STREAM, 0) or do { warn "socket: $!"; exit 2 };
    bind($sock, sockaddr_in($ARGV[1], inet_aton($ARGV[0]))) or do {
      exit 1 if $!{EADDRINUSE};
      warn "bind: $!"; exit 2;
    };
  ' "$1" "$2"
}

choose_port() {
  while true; do
    read -rp 'Порт панели [8080]: ' port
    port=${port:-8080}
    if ! [[ $port =~ ^[1-9][0-9]{3,4}$ && $port -ge 1024 && $port -le 65535 ]]; then
      echo 'Введите номер порта от 1024 до 65535.'
      continue
    fi
    if check_port "$host" "$port"; then
      break
    elif [[ $? == 1 ]]; then
      echo "Порт $port на адресе $host уже занят. Выберите другой порт."
    else
      fail "Не удалось проверить доступность $host:$port."
    fi
  done
}

choose_address() {
  local ip choice
  local addresses=(127.0.0.1)
  echo 'Как открывать панель?'
  echo '  0) Только на сервере или через SSH (по умолчанию)'
  for ip in $(hostname -I); do
    [[ $ip =~ ^(10|192\.168|172\.(1[6-9]|2[0-9]|3[01]))\. && $ip =~ ^[0-9.]+$ ]] || continue
    echo "  ${#addresses[@]}) $ip (только для доверенной сети, без шифрования)"
    addresses+=("$ip")
  done
  choice=0
  if (( ${#addresses[@]} > 1 )); then
    while true; do
      read -rp 'Номер [0]: ' choice
      choice=${choice:-0}
      [[ $choice =~ ^(0|[1-9][0-9]{0,3})$ ]] && (( choice < ${#addresses[@]} )) && break
      echo 'Выберите номер из списка.'
    done
  fi
  host=${addresses[choice]}
  port=18084
  if [[ $host != 127.0.0.1 ]]; then choose_port; fi
  origin=http://$host:$port
}

configure_password() {
  local version arch node password again
  version=$(sed -n 's/^NODE_VERSION=//p' installer/install.sh)
  case $(uname -m) in
    x86_64) arch=x64;;
    aarch64) arch=arm64;;
    *) fail 'Требуется amd64 или arm64.';;
  esac
  node=$root/runtime/node-v$version-linux-$arch/bin/node
  [[ -x $node ]] || fail 'Не найден Node.js установленной версии панели. Проверьте раздел про пароль в docs/install.md.'
  while true; do
    IFS= read -rsp 'Пароль панели (от 8 символов): ' password
    echo
    if (( ${#password} < 8 || $(printf %s "$password" | wc -c) > 1024 )); then
      echo 'Нужно от 8 символов до 1024 байт.'
      continue
    fi
    IFS= read -rsp 'Повторите пароль: ' again
    echo
    [[ "$password" == "$again" ]] && break
    echo 'Пароли не совпадают.'
  done
  [[ ! -e "$root/data/password.json" ]] || fail 'Пароль уже задан.'
  printf '%s\n' "$password" | runuser -u openflux -- "$node" "$root/app/current/dist/server/password-cli.js" "$root"
}

main() {
  local expected=$1
  shift
  local target=
  if [[ $# == 2 && $1 == --update && $2 =~ ^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$ ]]; then
    target=$2
    shift 2
  fi
  [[ $# == 0 || ( $# == 1 && $1 == --check ) ]] || fail 'Использование: bash install.sh [--check]'
  work=$(mktemp -d /tmp/openflux-quick.XXXXXXXX)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  base64 -d > files.tar || fail 'Не удалось прочитать архив. Скачайте установщик заново.'
  echo "$expected  files.tar" | sha256sum --check --status || fail 'Файл повреждён. Скачайте установщик заново.'
  tar -xf files.tar --no-same-owner
  if [[ ${1:-} == --check ]]; then
    bash installer/install-release.sh --check
    return
  fi
  (( EUID == 0 )) || fail 'Запустите установщик через sudo или от root.'
  if [[ -n $target ]]; then
    version=$(tar -xOzf release/openflux-panel.tar.gz package.json | sed -nE 's/^  "version": "([0-9]+\.[0-9]+\.[0-9]+)",$/\1/p')
    [[ $version == "$target" ]] || fail 'Выпуск изменился. Проверьте обновления ещё раз.'
    [[ -f /etc/openflux-panel.conf ]] || fail 'Панель не установлена.'
  else
    exec </dev/tty || fail 'Для установки требуется интерактивный терминал.'
  fi
  local root=/var/lib/openflux-panel host port origin
  export npm_config_progress=false npm_config_update_notifier=false
  local unit=/etc/systemd/system/openflux-panel.service
  if [[ -e /etc/openflux-panel-v2.conf || -e /etc/systemd/system/openflux-panel-v2.service ]]; then
    fail 'Обнаружена панель со старыми именами служб. Обновление не поддерживается. Используйте чистую систему.'
  fi
  if [[ -f /etc/openflux-panel.conf ]]; then
    [[ $(head -n1 /etc/openflux-panel.conf) == "$root" && -f $unit ]] || fail 'Обнаружена нестандартная установка. Используйте tools/deploy.sh.'
    host=$(sed -n 's/^Environment=PANEL_HOST=//p' "$unit")
    port=$(sed -n 's/^Environment=PANEL_PORT=//p' "$unit")
    origin=$(sed -n 's/^Environment=PANEL_ORIGIN=//p' "$unit")
    [[ -n $host && -n $port ]] || fail 'Не удалось определить адрес установленной панели.'
    if cmp -s release/BUILD.json "$root/app/current/BUILD.json"; then
      echo 'Эта версия панели уже установлена.'
    else
      if [[ -z $target ]]; then
        local answer
        read -rp 'Заменить установленную сборку? Панель ненадолго остановится. [y/N] ' answer
        [[ $answer == y || $answer == Y ]] || return 0
      fi
      bash installer/install-release.sh --check
      OPENFLUX_BACKUP=yes bash installer/install-release.sh --listen "$host" --port "$port" --origin "$origin"
    fi
  else
    [[ ! -e $root && ! -e $unit ]] || fail 'Найдены файлы предыдущей установки. Проверьте конфигурацию.'
    choose_address
    echo 'Устанавливаю OpenFlux Panel…'
    bash installer/install-release.sh --listen "$host" --port "$port" --origin "$origin"
  fi
  if [[ -z $target && ! -e "$root/data/password.json" ]]; then configure_password; fi
  echo "Адрес панели: ${origin:-http://127.0.0.1:$port}/"
  if [[ $host == 127.0.0.1 ]]; then
    echo "Для доступа с компьютера откройте туннель: ssh -N -L $port:127.0.0.1:$port USER@SERVER"
  fi
}
