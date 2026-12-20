#!/usr/bin/env bash
# 取得が途中で切れても、関数全体を読み終えるまでは導入を開始しない。
main() (
  set -euo pipefail

  if (( EUID == 0 )); then
    printf '%s\n' 'sudo を付けずに実行してください。' >&2
    exit 1
  fi
  if ! { exec </dev/tty; } 2>/dev/null; then
    printf '%s\n' '対話できる端末から実行してください。' >&2
    exit 1
  fi

  if [[ -e /etc/apt/sources.list.d/codexia.list ]]; then
    printf '%s\n' 'APT設定が重複します。/etc/apt/sources.list.d/codexia.list を無効にしてから実行してください。' >&2
    exit 1
  fi

  sources=$(mktemp)
  trap 'rm -f -- "$sources"' EXIT
  url=https://raw.githubusercontent.com/yohn-jp/codexia/main/deploy/apt/codexia.sources
  if command -v curl >/dev/null; then
    curl --proto '=https' --proto-redir '=https' -fsSL "$url" -o "$sources"
  else
    wget --https-only --max-redirect=0 -qO "$sources" "$url"
  fi
  sudo install -m 0644 -- "$sources" /etc/apt/sources.list.d/codexia.sources
  sudo apt-get -o APT::Update::Error-Mode=any update
  sudo apt-get install -y codexia-bootstrap

  sudo /usr/bin/codexia-bootstrap run "$@"
)

{ main "$@"; }
