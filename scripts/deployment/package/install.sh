#!/usr/bin/env bash
# 導入入口（docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc, CLI-15）。第二のCLI・配備エンジンではない。
# 公開ReleaseのcodexiaをAttestationで検証し、host.lock配下でapt/dpkgへ渡し、承認後にホスト前提を整えて既存入口を起動するだけ。
# rootで実行するのは、Ubuntuアーカイブの署名済みパッケージ、Attestation検証済みの.deb（maintainer scriptは対象OS確認のみ）、
# およびその.debが同梱する固定版の補助スクリプトだけである。
#
#   sudo ./install.sh --repository <owner>/codexia [--release-tag bootstrap-vX.Y.Z]
set -euo pipefail

readonly SERVICE_USER=codexia
readonly PACKAGE_ROOT=/usr/lib/codexia-bootstrap
readonly ANSIBLE_ENV=/opt/codexia/ansible
readonly GITHUB_WEB=https://github.com
readonly GITHUB_API=https://api.github.com
repository=""
release_tag=""
create_account=false
switch_sudo=false
passthrough=()
operator=""
work=""
approval_tty=/dev/tty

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
  [[ "$repository" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/codexia$ ]] || die "--repository <owner>/codexia が必要（資格・URL・別hostは受け付けない）"
  [[ -z "$release_tag" || "$release_tag" =~ ^bootstrap-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--release-tag は bootstrap-vX.Y.Z の形式で指定する"
}

check_start() {
  [[ "$(id -u)" == 0 ]] || die "sudo で実行する"
  operator="${SUDO_USER:-}"
  [[ -n "$operator" && "$operator" != root && "$operator" != "$SERVICE_USER" ]] || die "運用者として sudo で実行する（rootログインとサービスアカウントでは実行しない）"
  # shellcheck disable=SC1091
  [[ "$(. /etc/os-release && printf '%s %s' "${ID:-}" "${VERSION_ID:-}")" == "ubuntu 26.04" && "$(uname -m)" == x86_64 ]] || die "対象は Ubuntu 26.04 x86-64 の専用VM"
  ( : <"$approval_tty" ) 2>/dev/null || die "端末（/dev/tty）を読めない。SSHで端末を割り当てて実行する（ssh -t）"
}

cleanup() { if [[ -n "$work" ]]; then rm -rf -- "$work"; fi; }

# 検証ツール（gh）の信頼はUbuntuアーカイブの署名に置く。導入済みのものは更新も削除もしない。
ensure_download_packages() {
  local package missing=()
  for package in gh ca-certificates curl python3; do
    dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -qx 'install ok installed' || missing+=("$package")
  done
  ((${#missing[@]} > 0)) || return 0
  note "取得・検証に必要な未導入パッケージを導入する: ${missing[*]}"
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${missing[@]}"
}

fetch() { curl --fail --location --silent --show-error --retry 2 --connect-timeout 10 --max-time 600 "$1" ${2:+--output "$2"}; }

resolve_release_tag() {
  [[ -z "$release_tag" ]] || return 0
  release_tag="$(fetch "$GITHUB_API/repos/$repository/releases?per_page=100" | python3 -c '
import json, re, sys
for release in json.load(sys.stdin):
    match = re.fullmatch(r"bootstrap-v([0-9]+\.[0-9]+\.[0-9]+)", release["tag_name"])
    names = {asset["name"] for asset in release.get("assets", [])}
    if match and not release["draft"] and not release["prerelease"] and f"codexia-bootstrap_{match[1]}_amd64.deb" in names:
        print(release["tag_name"]); break
else:
    sys.exit(1)')" || die "公開Bootstrap Releaseを取得できない（$repository）。--release-tag で指定できる"
}

# 検証前の成果物をdpkgへ渡さない。署名者は対象repositoryのmain上の署名workflowに限る。
download_and_verify() {
  local version="${release_tag#bootstrap-v}" base="$GITHUB_WEB/$repository/releases/download/$release_tag" name
  name="codexia-bootstrap_${version}_amd64.deb"
  work="$(mktemp -d /var/tmp/codexia-install.XXXXXX)"
  chmod 0755 "$work"
  fetch "$base/$name" "$work/$name" || die "$name を取得できない"
  fetch "$base/$name.sigstore.json" "$work/$name.sigstore.json" || die "Attestation を取得できない"
  gh attestation verify "$work/$name" --bundle "$work/$name.sigstore.json" --repo "$repository" \
    --signer-workflow "$repository/.github/workflows/bootstrap-package.yml" --source-ref refs/heads/main --deny-self-hosted-runners >/dev/null ||
    die "Attestation を検証できない。この成果物は導入しない"
  [[ "$(dpkg-deb -f "$work/$name" Package Version Architecture | tr '\n' ' ')" == "Package: codexia-bootstrap Version: $version Architecture: amd64 " ]] ||
    die ".debのPackage/Version/Architectureが公開Releaseと一致しない"
  deb="$work/$name"
}

# maintainer scriptを実行せずに、検証済み.debから契約ファイルだけを読む。
contract_value() { dpkg-deb --fsys-tarfile "$deb" | tar -xO ./usr/lib/codexia-bootstrap/deploy/product-contract.json | python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"; }

# 既存のhost.lock（サービス所有・0600・symlink不可）を開き、保持したまま導入を実行する。ロック前のサービス不在は排他対象が無い。
install_package() {
  local uid gid home lock
  uid="$(contract_value serviceUid)"; gid="$(contract_value serviceGid)"
  [[ "$uid" =~ ^[1-9][0-9]*$ && "$gid" =~ ^[1-9][0-9]*$ ]] || die "product-contract.json のサービスアカウント契約が不正"
  home="$(getent passwd "$SERVICE_USER" | cut -d: -f6 || true)"
  lock="$home/.local/state/codexia-deploy/host.lock"
  if [[ -z "$home" || ! -e "$lock" ]]; then
    note "配備のhost.lockが無いため、排他対象の配備は存在しない"
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$deb"
    return
  fi
  python3 -I - "$lock" "$uid" "$gid" "$deb" <<'PY'
import fcntl, os, stat, sys
lock, uid, gid, deb = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
os.setegid(gid); os.seteuid(uid)
try:
    fd = os.open(lock, os.O_RDWR | os.O_NOFOLLOW)
    info = os.fstat(fd)
    parent = os.lstat(os.path.dirname(lock))
    if not stat.S_ISREG(info.st_mode) or (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (uid, gid, 0o600) or not stat.S_ISDIR(parent.st_mode) or parent.st_uid != uid:
        raise RuntimeError("host.lock の所有者・mode・種別が不正")
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except (OSError, RuntimeError) as error:
    print(f"停止: 稼働中の配備がhost.lockを保持しているか、host.lockを開けない（{error}）。変更しない", file=sys.stderr)
    raise SystemExit(2)
finally:
    os.seteuid(0); os.setegid(0)
os.set_inheritable(fd, True)
os.execv("/usr/bin/apt-get", ["apt-get", "install", "-y", "-qq", "--no-install-recommends", deb])
PY
}

sudo_is_rs() { [[ "$(/usr/bin/sudo --version 2>/dev/null | head -n 1)" == sudo-rs* ]]; }

ask() { local answer; printf '%s [y/N]: ' "$1" >>"$approval_tty"; read -r answer <"$approval_tty" || answer=""; [[ "$answer" =~ ^(y|Y|yes|YES)$ ]]; }

# R4の期限付きsudoers（NOTAFTER）はsudo-rsが扱えない。既定sudoの切替はホスト変更であり、既定Noの明示承認を要する。
ensure_original_sudo() {
  sudo_is_rs || return 0
  [[ "$switch_sudo" == true ]] || ask "既定のsudoがsudo-rsでR4の一時sudoersを扱えない。sudo.wsへ切り替える（sudo-rsは削除しない）。続けるか" ||
    die "承認されなかった。sudoは変更していない。同じ入口を再実行すると再開できる"
  [[ -x /usr/bin/sudo.ws && -x /usr/sbin/visudo.ws ]] || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends sudo
  update-alternatives --set sudo /usr/bin/sudo.ws >/dev/null
  ! sudo_is_rs && [[ "$(readlink -f /usr/sbin/visudo)" == /usr/sbin/visudo.ws ]] || die "sudo.ws への切替を確認できない"
}

# uid/gid・名前が契約と異なる既存の主体は採用も変更もしない。作成は既定Noの明示承認の後だけ。
ensure_service_account() {
  local uid gid existing
  uid="$(contract_value serviceUid)"; gid="$(contract_value serviceGid)"
  existing="$(getent passwd "$SERVICE_USER" || true)"
  if [[ -n "$existing" ]]; then
    IFS=: read -r name _ eu eg _ home _ <<<"$existing"
    [[ "$name" == "$SERVICE_USER" && "$eu" == "$uid" && "$eg" == "$gid" && "$home" == /* ]] || die "既存の $SERVICE_USER が product-contract.json と一致しない。変更しない"
  else
    [[ -z "$(getent passwd "$uid" || true)" && -z "$(getent group "$uid" || true)" && -z "$(getent group "$SERVICE_USER" || true)" ]] ||
      die "契約のuid/gidまたは名前 $SERVICE_USER が他の主体に使われている。変更しない"
    [[ "$create_account" == true ]] || ask "Codexia専用アカウント $SERVICE_USER（uid/gid $uid/$gid、パスワードロック）を作成する。続けるか" ||
      die "承認されなかった。アカウントは作成していない。同じ入口を再実行すると再開できる"
    groupadd --gid "$gid" "$SERVICE_USER"
    useradd --uid "$uid" --gid "$gid" --create-home --shell /bin/bash "$SERVICE_USER"
    passwd --lock "$SERVICE_USER" >/dev/null
    chmod 0700 "$(getent passwd "$SERVICE_USER" | cut -d: -f6)"
  fi
  # /run/user/<uid>（tmpfs）のため。R4が同じlingerを冪等に有効化する。
  [[ "$(loginctl show-user "$SERVICE_USER" --property=Linger --value 2>/dev/null || true)" == yes ]] || loginctl enable-linger "$SERVICE_USER"
}

# Ansibleは固定版（requirements.txt）を、SHA-256固定のuvを使う既存のpython-env.shで導入する。
ensure_ansible() {
  if [[ ! -x "$ANSIBLE_ENV/bin/ansible-playbook" ]]; then
    install -d -m 0755 /opt/codexia
    bash "$PACKAGE_ROOT/scripts/shared/python-env.sh" create python3 "$ANSIBLE_ENV" -r "$PACKAGE_ROOT/deploy/ansible/requirements.txt"
  fi
  [[ "$("$ANSIBLE_ENV/bin/ansible-playbook" --version 2>/dev/null | head -n 1)" == "ansible-playbook [core 2.21.6]" ]] || die "Ansibleのversionが固定値と一致しない"
}

main() {
  exec 0</dev/null
  trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
  trap cleanup EXIT
  parse_arguments "$@"
  check_start
  ensure_download_packages
  resolve_release_tag
  download_and_verify
  install_package
  ensure_original_sudo
  ensure_service_account
  ensure_ansible
  trap - EXIT; cleanup
  note "導入が完了した。続けて初回配備（Bootstrap）を開始する"
  exec /usr/bin/codexia-bootstrap run --repository "$repository" "${passthrough[@]}" <"$approval_tty"
}

if [[ "${BASH_SOURCE[0]:-$0}" == "$0" ]]; then main "$@"; fi
