#!/usr/bin/env bash
# One-command entry for the first deployment (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc, CLI-15).
#
#   sudo bash -c 'set -o pipefail; curl -fsSL https://raw.githubusercontent.com/<owner>/<repository>/main/scripts/deployment/local/install.sh |
#     bash -s -- --repository <owner>/<repository>'
#
# This is NOT a second CLI or deployment engine. It only fetches the certified source, then calls the existing
# prepare-host.sh and codexia-bootstrap. Signature verification, authorization, approval and every deployment decision stay
# in bootstrap.mjs. Root code (prepare-host.sh) runs only from a commit that is in the history of the repository's main.
set -euo pipefail

readonly SERVICE_USER=codexia
readonly GITHUB_WEB=https://github.com
readonly GITHUB_API=https://api.github.com
repository=""
release_tag=""
create_account=false
switch_sudo=false
passthrough=()
operator=""
operator_uid=""
operator_home=""
partial=""
checkout=""

die() { printf '停止: %s\n' "$1" >&2; exit 2; }
note() { printf '%s\n' "$1"; }

parse_arguments() {
  while (($#)); do
    case "$1" in
      --repository) [[ $# -ge 2 ]] || die "--repository に <owner>/codexia を指定する"; repository="$2"; shift 2 ;;
      --release-tag) [[ $# -ge 2 ]] || die "--release-tag に tag を指定する"; release_tag="$2"; shift 2 ;;
      --create-service-account) create_account=true; shift ;;
      --switch-sudo-ws) switch_sudo=true; shift ;;
      --) shift; passthrough+=("$@"); break ;;
      *) passthrough+=("$1"); shift ;;
    esac
  done
  [[ "$repository" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/codexia$ ]] ||
    die "--repository <owner>/codexia が必要（資格・URL・別hostは受け付けない）"
  [[ -z "$release_tag" || "$release_tag" =~ ^bootstrap-v[0-9A-Za-z._-]+$ ]] || die "--release-tag は bootstrap-v* の形式で指定する"
}

# Same account/platform preconditions as prepare-host.sh; nothing is changed before they hold.
check_start() {
  [[ "$(id -u)" == 0 ]] || die "sudo で実行する（READMEの一行を使う）"
  operator="${SUDO_USER:-}"
  [[ -n "$operator" && "$operator" != root && "$operator" != "$SERVICE_USER" ]] ||
    die "運用者として sudo で実行する（rootログインとサービスアカウントでは実行しない）"
  local account name _ home
  account="$(getent passwd "$operator")" || die "運用者アカウントを確認できない"
  IFS=: read -r name _ operator_uid _ _ home _ <<<"$account"
  [[ "$operator_uid" =~ ^[1-9][0-9]*$ && "$home" == /* && -d "$home" ]] || die "運用者のHOMEを確認できない"
  operator_home="$home"
  checkout="$operator_home/codexia"
  # shellcheck disable=SC1091
  [[ "$(. /etc/os-release && printf '%s %s' "${ID:-}" "${VERSION_ID:-}")" == "ubuntu 26.04" && "$(uname -m)" == x86_64 ]] ||
    die "対象は Ubuntu 26.04 x86-64 の専用VM"
  ( : </dev/tty ) 2>/dev/null || die "端末（/dev/tty）を読めない。SSHで端末を割り当てて実行する（ssh -t）"
}

# Everything that touches the operator's checkout runs as the operator, never as root, and never loosens safe.directory.
as_operator() {
  sudo -u "#$operator_uid" -H /usr/bin/env -i HOME="$operator_home" PATH=/usr/bin:/bin LANG=C.UTF-8 GIT_TERMINAL_PROMPT=0 "$@"
}

ensure_download_packages() {
  local package missing=()
  for package in git python3 curl ca-certificates; do
    dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -qx 'install ok installed' || missing+=("$package")
  done
  ((${#missing[@]} > 0)) || return 0
  note "取得に必要な未導入パッケージを導入する: ${missing[*]}"
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${missing[@]}"
}

fetch_text() { curl --fail --location --silent --show-error --retry 2 --connect-timeout 10 --max-time 60 "$1"; }

resolve_release_tag() {
  [[ -z "$release_tag" ]] || return 0
  local page=1
  while :; do
    release_tag="$(fetch_text "$GITHUB_API/repos/$repository/releases?per_page=100&page=$page" | python3 -c '
import json, sys
releases = json.load(sys.stdin)
if not isinstance(releases, list):
    sys.exit(1)
for release in releases:
    names = {asset["name"] for asset in release.get("assets", [])}
    if not release["draft"] and not release["prerelease"] and release["tag_name"].startswith("bootstrap-v") \
            and "bootstrap-release.json" in names:
        print(release["tag_name"])
        break
else:
    if len(releases) != 100:
        sys.exit(1)')" || die "公開Bootstrap Releaseを取得できない（$repository）。--release-tag で指定できる"
    [[ -z "$release_tag" ]] || break
    page=$((page + 1))
  done
  [[ "$release_tag" =~ ^bootstrap-v[0-9A-Za-z._-]+$ ]] || die "Release tag の形式が不正"
}

fetch_main_sha() {
  local sha
  sha="$(fetch_text "$GITHUB_WEB/$repository/releases/download/$release_tag/bootstrap-release.json" | python3 -c '
import json, re, sys
sha = json.load(sys.stdin)["mainSha"]
if not re.fullmatch(r"[0-9a-f]{40}", sha):
    sys.exit(1)
print(sha)')" || die "bootstrap-release.json の mainSha を取得できない（$release_tag）"
  printf '%s\n' "$sha"
}

repository_from_origin() {
  local origin="$1" name
  case "$origin" in
    https://github.com/*) name="${origin#https://github.com/}" ;;
    ssh://git@github.com/*) name="${origin#ssh://git@github.com/}" ;;
    git@github.com:*) name="${origin#git@github.com:}" ;;
    *) return 1 ;;
  esac
  printf '%s\n' "${name%.git}"
}

# The SHA must be in main's history; a commit that exists only in the fork network is refused before any root code runs.
assert_sha_on_main() {
  local dir="$1" sha="$2"
  as_operator git -C "$dir" cat-file -e "$sha^{commit}" 2>/dev/null || die "mainSha がリポジトリに存在しない"
  as_operator git -C "$dir" merge-base --is-ancestor "$sha" refs/remotes/origin/main 2>/dev/null ||
    die "mainSha が main の履歴上にない。認定commitとして扱わない"
}

cleanup() {
  if [[ -n "$partial" ]]; then as_operator rm -rf -- "$partial" || true; fi
}

prepare_operator_checkout() {
  local sha="$1" url="$GITHUB_WEB/$repository.git" top status origin existing
  if [[ -e "$checkout" || -L "$checkout" ]]; then
    [[ ! -L "$checkout" && ! -L "$checkout/.git" && -d "$checkout/.git" ]] || die "$checkout は通常のGit作業ツリーではない。変更しない"
    [[ "$(stat -c %u "$checkout")" == "$operator_uid" ]] || die "$checkout の所有者が運用者ではない。変更しない"
    top="$(as_operator git -C "$checkout" rev-parse --show-toplevel 2>/dev/null)" || die "$checkout のGit作業ツリーを確認できない。変更しない"
    [[ "$top" == "$checkout" ]] || die "$checkout はGit作業ツリーの最上位ではない。変更しない"
    status="$(as_operator git -C "$checkout" status --porcelain --untracked-files=all)" || die "$checkout のGit statusを確認できない。変更しない"
    [[ -z "$status" ]] || die "$checkout に未コミット/未追跡の変更がある。変更しない"
    origin="$(as_operator git -C "$checkout" config --get remote.origin.url 2>/dev/null)" || die "$checkout のoriginを確認できない。変更しない"
    existing="$(repository_from_origin "$origin")" || die "$checkout のoriginがGitHubのCodexiaではない。変更しない"
    [[ "$existing" == "$repository" ]] || die "$checkout のrepositoryが $repository と異なる。変更しない"
    note "認定mainを取得する（既存checkoutを更新）"
    as_operator git -C "$checkout" fetch --quiet "$url" "+refs/heads/main:refs/remotes/origin/main"
    assert_sha_on_main "$checkout" "$sha"
    as_operator git -C "$checkout" checkout --quiet --detach "$sha"
    return 0
  fi
  note "認定checkoutを取得する（$checkout）"
  partial="$(as_operator mktemp -d "$operator_home/.codexia-install.XXXXXX")"
  as_operator git clone --quiet --no-checkout --branch main "$url" "$partial/codexia"
  assert_sha_on_main "$partial/codexia" "$sha"
  as_operator git -C "$partial/codexia" checkout --quiet --detach "$sha"
  as_operator mv -T -- "$partial/codexia" "$checkout" || die "$checkout を配置できない"
  as_operator rmdir -- "$partial"
  partial=""
}

# Terminal for the approval (overridable only by tests); it is the controlling terminal, never stdin or a log.
approval_tty=/dev/tty

# Pre-Node approval screen: plain text only (no colour, cursor control or escape sequences), short lines for 40 columns.
# Every interpolated value is validated as digits or a fixed name first, so no external text can reach the terminal.
approval_screen() {
  local uid="$1" gid="$2"
  [[ "$uid" =~ ^[1-9][0-9]*$ && "$gid" =~ ^[1-9][0-9]*$ ]] || die "product-contract.json のサービスアカウント契約を読めない"
  cat <<SCREEN

== サービスアカウントの作成 ==
Codexia 専用のOSアカウントが
ありません。作成を承認すると、
このVMに次を作る。

作成・導入するもの
  - アカウント $SERVICE_USER
    uid/gid $uid/$gid
    パスワードロック
  - その HOME と認定checkout・依存
  - /opt/codexia の Node.js・gh・Ansible
  - 未導入の配布パッケージだけ

変更しないもの
  - sshd・authorized_keys・firewall
  - 既存unit・データ・State・秘密
  - sudoers

承認しない場合
  アカウントも /opt も変更せず停止する。
  再開は、同じ一行の再実行。

SCREEN
}

# The service account is created only after an explicit, default-No approval on the terminal.
decide_service_account() {
  getent passwd "$SERVICE_USER" >/dev/null && return 0
  [[ "$create_account" == true ]] && return 0
  local uid gid answer
  read -r uid gid < <(python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); print(c["serviceUid"], c["serviceGid"])' "$checkout/deploy/product-contract.json") ||
    die "product-contract.json を読めない"
  [[ -n "$uid" && -n "$gid" ]] || die "product-contract.json のサービスアカウント契約を読めない"
  approval_screen "$uid" "$gid" >>"$approval_tty"
  printf 'このアカウントを作成して続けるか [y/N]: ' >>"$approval_tty"
  read -r answer <"$approval_tty" || answer=""
  case "$answer" in y|Y|yes|YES) create_account=true ;; *) die "承認されなかった。サービスアカウントは作成していない。同じ一行を再実行すると再開できる" ;; esac
}

# The R4 privilege lease needs sudoers `NOTAFTER`, which Ubuntu 26.04's default sudo-rs rejects. Switching the default to the
# original sudo (sudo.ws) is a host change, so it needs the operator's explicit, default-No approval.
decide_sudo_provider() {
  [[ "$(/usr/bin/sudo --version 2>/dev/null | head -n 1)" == sudo-rs* ]] || return 0
  [[ "$switch_sudo" == true ]] && return 0
  local answer
  printf '既定のsudoはsudo-rsで、R4の一時sudoers（NOTAFTER）を扱えない。\n既定のsudoをsudo.wsへ切り替える（sudo-rsは削除しない。update-alternatives）。続けるか [y/N]: ' >>"$approval_tty"
  read -r answer <"$approval_tty" || answer=""
  case "$answer" in y|Y|yes|YES) switch_sudo=true ;; *) die "承認されなかった。sudoは変更していない。同じ一行を再実行すると再開できる" ;; esac
}

main() {
  # The script arrives on stdin when piped from curl; no child may read (consume) it, and prompts use /dev/tty.
  exec 0</dev/null
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  trap cleanup EXIT
  parse_arguments "$@"
  check_start
  ensure_download_packages
  resolve_release_tag
  local sha
  sha="$(fetch_main_sha)"
  prepare_operator_checkout "$sha"
  decide_service_account
  decide_sudo_provider
  # --installer-continues: this script prints the single completion line and starts the run itself.
  local flags=(--installer-continues)
  if [[ "$create_account" == true ]]; then flags+=(--create-service-account); fi
  if [[ "$switch_sudo" == true ]]; then flags+=(--switch-sudo-ws); fi
  bash "$checkout/scripts/deployment/local/prepare-host.sh" "${flags[@]}"
  trap - EXIT
  note "事前準備が完了した。続けて初回配備（Bootstrap）を開始する"
  exec /usr/local/bin/codexia-bootstrap run --release-tag "$release_tag" "${passthrough[@]}" </dev/tty
}

if [[ "${BASH_SOURCE[0]:-$0}" == "$0" ]]; then main "$@"; fi
