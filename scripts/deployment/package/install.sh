#!/usr/bin/env bash
# 導入入口（docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc, CLI-15）。第二のCLI・配備エンジンではない。
# 公開ReleaseのcodexiaをAttestationで検証し、host.lock配下でapt/dpkgへ渡し、承認後にホスト前提を整えて既存入口を起動するだけ。
# rootで実行するのは、Ubuntuアーカイブの署名済みパッケージ、検証済みの.deb（maintainer scriptは対象OS確認のみ）、
# およびその.debが同梱する固定版の補助スクリプトだけである。
#
#   sudo ./install.sh --repository <owner>/codexia [--package-tag bootstrap-vX.Y.Z] [--release-tag <製品配備Manifestのtag>] [--repository-id <id> --owner-id <id>]
#   sudo ./install.sh --repository <owner>/codexia --remove
#   隔離検証VM専用: --isolated-vm-deb <path>（PR Artifact。Attestationを検証しない。本番認定ではない）
set -euo pipefail

readonly SERVICE_USER=codexia
readonly PACKAGE_ROOT=/usr/lib/codexia-bootstrap
readonly ANSIBLE_ENV=/opt/codexia/ansible
readonly GITHUB_WEB=https://github.com
readonly GITHUB_API=https://api.github.com
repository=""
repository_id=""
owner_id=""
package_tag=""
isolated_deb=""
create_account=false
switch_sudo=false
remove=false
start=true
locked=false
passthrough=()
work=""
deb=""
approval_tty=/dev/tty

die() { printf '停止: %s\n' "$1" >&2; exit 2; }
note() { printf '%s\n' "$1"; }

parse_arguments() {
  while (($#)); do
    case "$1" in
      --repository) [[ $# -ge 2 ]] || die "--repository に <owner>/codexia を指定する"; repository="$2"; shift 2 ;;
      --repository-id) [[ $# -ge 2 ]] || die "--repository-id が必要"; repository_id="$2"; shift 2 ;;
      --owner-id) [[ $# -ge 2 ]] || die "--owner-id が必要"; owner_id="$2"; shift 2 ;;
      --package-tag) [[ $# -ge 2 ]] || die "--package-tag に tag を指定する"; package_tag="$2"; shift 2 ;;
      --isolated-vm-deb) [[ $# -ge 2 ]] || die "--isolated-vm-deb に .deb を指定する"; isolated_deb="$2"; shift 2 ;;
      --create-service-account) create_account=true; shift ;;
      --switch-sudo-ws) switch_sudo=true; shift ;;
      --remove) remove=true; shift ;;
      --no-start) start=false; shift ;;
      --locked) locked=true; shift ;;
      --) shift; passthrough+=("$@"); break ;;
      *) passthrough+=("$1"); shift ;;
    esac
  done
  [[ "$repository" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/codexia$ ]] || die "--repository <owner>/codexia が必要（資格・URL・別hostは受け付けない）"
  [[ -z "$package_tag" || "$package_tag" =~ ^bootstrap-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--package-tag は bootstrap-vX.Y.Z の形式で指定する"
  [[ -z "$repository_id$owner_id" || ( "$repository_id" =~ ^[1-9][0-9]*$ && "$owner_id" =~ ^[1-9][0-9]*$ ) ]] || die "--repository-id と --owner-id は数値で同時に指定する"
}

check_start() {
  [[ "$(id -u)" == 0 ]] || die "sudo で実行する"
  [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != root && "$SUDO_USER" != "$SERVICE_USER" ]] || die "運用者として sudo で実行する（rootログインとサービスアカウントでは実行しない）"
  # shellcheck disable=SC1091
  [[ "$(. /etc/os-release && printf '%s %s' "${ID:-}" "${VERSION_ID:-}")" == "ubuntu 26.04" && "$(uname -m)" == x86_64 ]] || die "対象は Ubuntu 26.04 x86-64 の専用VM"
  if [[ "$start" == true ]]; then ( : <"$approval_tty" ) 2>/dev/null || die "端末（/dev/tty）を読めない。SSHで端末を割り当てて実行する（ssh -t）"; fi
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
api() { fetch "$GITHUB_API/$1"; }
json() { python3 -c 'import json,sys; v=json.load(sys.stdin)
for key in sys.argv[1].split("."): v=v[int(key)] if key.isdigit() else v[key]
print(v)' "$1"; }

resolve_package_tag() {
  [[ -z "$package_tag" ]] || return 0
  package_tag="$(api "repos/$repository/releases?per_page=100" | python3 -c '
import json, re, sys
for release in json.load(sys.stdin):
    match = re.fullmatch(r"bootstrap-v([0-9]+\.[0-9]+\.[0-9]+)", release["tag_name"])
    if match and not release["draft"] and not release["prerelease"]:
        print(release["tag_name"]); break
else:
    sys.exit(1)')" || die "公開Bootstrap Releaseを取得できない（$repository）。--package-tag で指定できる"
}

# 検証前の成果物をdpkgへ渡さない。署名者は対象repositoryのmain上の署名workflow、承認するsourceはReleaseのtagが指すmain上のcommit、
# repository/owner IDは公式APIおよび（指定時は）運用者が独立に確認した値と一致しなければならない。
download_and_verify() {
  work="$(mktemp -d /var/tmp/codexia-install.XXXXXX)"
  chmod 0755 "$work"
  if [[ -n "$isolated_deb" ]]; then
    [[ -f /etc/codexia/isolated-vm && ! -L /etc/codexia/isolated-vm ]] || die "--isolated-vm-deb は隔離検証VMの印（/etc/codexia/isolated-vm）がある環境でだけ使える"
    [[ -f "$isolated_deb" ]] || die "--isolated-vm-deb のファイルがない"
    note "隔離検証VM専用: Attestationを検証しない（本番認定ではない）"
    cp -- "$isolated_deb" "$work/package.deb"
    deb="$work/package.deb"
    [[ "$(dpkg-deb -f "$deb" Package Architecture | tr '\n' ' ')" == "Package: codexia-bootstrap Architecture: amd64 " ]] || die ".debのPackage/Architectureが不正"
    return
  fi
  resolve_package_tag
  local version="${package_tag#bootstrap-v}" base="$GITHUB_WEB/$repository/releases/download/$package_tag" name ref sha status official_repo official_id official_owner claims
  name="codexia-bootstrap_${version}_amd64.deb"
  fetch "$base/$name" "$work/$name" || die "$name を取得できない"
  fetch "$base/$name.sigstore.json" "$work/$name.sigstore.json" || die "Attestation を取得できない"
  ref="$(api "repos/$repository/git/ref/tags/$package_tag")"
  [[ "$(printf '%s' "$ref" | json object.type)" == commit ]] || die "Release tag が commit を指していない"
  sha="$(printf '%s' "$ref" | json object.sha)"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "Release tag のcommitを確認できない"
  status="$(api "repos/$repository/compare/$sha...main" | json status)"
  [[ "$status" == ahead || "$status" == identical ]] || die "Release のcommitが保護mainの履歴上にない"
  claims="$(gh attestation verify "$work/$name" --bundle "$work/$name.sigstore.json" --repo "$repository" \
    --signer-workflow "$repository/.github/workflows/bootstrap-package-release.yml" --source-ref refs/heads/main --source-digest "$sha" \
    --deny-self-hosted-runners --format json)" || die "Attestation を検証できない。この成果物は導入しない"
  official_repo="$(api "repos/$repository")"
  official_id="$(printf '%s' "$official_repo" | json id)"; official_owner="$(printf '%s' "$official_repo" | json owner.id)"
  [[ -z "$repository_id" || ( "$repository_id" == "$official_id" && "$owner_id" == "$official_owner" ) ]] || die "指定のrepository/owner IDが公式の値と一致しない"
  printf '%s' "$claims" | python3 -c '
import json, sys
repo_id, owner_id, sha = sys.argv[1:]
certificate = json.load(sys.stdin)[0]["verificationResult"]["signature"]["certificate"]
if str(certificate.get("sourceRepositoryIdentifier")) != repo_id or str(certificate.get("sourceRepositoryOwnerIdentifier")) != owner_id or certificate.get("sourceRepositoryDigest") != sha:
    sys.exit(1)' "$official_id" "$official_owner" "$sha" || die "Attestation のrepository/owner ID・source SHAが承認値と一致しない"
  [[ "$(dpkg-deb -f "$work/$name" Package Version Architecture | tr '\n' ' ')" == "Package: codexia-bootstrap Version: $version Architecture: amd64 " ]] ||
    die ".debのPackage/Version/Architectureが公開Releaseと一致しない"
  deb="$work/$name"
}

# maintainer scriptを実行せずに、検証済み.debから契約ファイルだけを読む。
contract_value() { dpkg-deb --fsys-tarfile "$deb" | tar -xO ./usr/lib/codexia-bootstrap/deploy/product-contract.json | python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"; }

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
  local uid gid existing name eu eg home
  uid="$(contract_value serviceUid)"; gid="$(contract_value serviceGid)"
  [[ "$uid" =~ ^[1-9][0-9]*$ && "$gid" =~ ^[1-9][0-9]*$ ]] || die "product-contract.json のサービスアカウント契約が不正"
  existing="$(getent passwd "$SERVICE_USER" || true)"
  if [[ -n "$existing" ]]; then
    IFS=: read -r name _ eu eg _ home _ <<<"$existing"
    [[ "$name" == "$SERVICE_USER" && "$eu" == "$uid" && "$eg" == "$gid" && "$home" == /* ]] || die "既存の $SERVICE_USER が product-contract.json と一致しない。変更しない"
  else
    [[ -z "$(getent passwd "$uid" || true)" && -z "$(getent group "$gid" || true)" && -z "$(getent group "$SERVICE_USER" || true)" ]] ||
      die "契約のuid/gidまたは名前 $SERVICE_USER が他の主体に使われている。変更しない"
    [[ "$create_account" == true ]] || ask "Codexia専用アカウント $SERVICE_USER（uid/gid $uid/$gid、パスワードロック）を作成する。続けるか" ||
      die "承認されなかった。アカウントは作成していない。同じ入口を再実行すると再開できる"
    groupadd --gid "$gid" "$SERVICE_USER"
    useradd --uid "$uid" --gid "$gid" --create-home --shell /bin/bash "$SERVICE_USER"
    passwd --lock "$SERVICE_USER" >/dev/null
    chmod 0700 "$(getent passwd "$SERVICE_USER" | cut -d: -f6)"
  fi
  # /run/user/<uid>（tmpfs）のため。R4が同じlingerを冪等に有効化する。systemdが無い環境では省略する。
  if [[ -d /run/systemd/system ]] && [[ "$(loginctl show-user "$SERVICE_USER" --property=Linger --value 2>/dev/null || true)" != yes ]]; then
    loginctl enable-linger "$SERVICE_USER"
  fi
}

# Ansibleは固定版（requirements.txt）を、SHA-256固定のuvを使う既存のpython-env.shで導入する。
ensure_ansible() {
  if [[ ! -x "$ANSIBLE_ENV/bin/ansible-playbook" ]]; then
    install -d -m 0755 /opt/codexia
    bash "$PACKAGE_ROOT/scripts/shared/python-env.sh" create python3 "$ANSIBLE_ENV" -r "$PACKAGE_ROOT/deploy/ansible/requirements.txt"
  fi
  local pinned
  pinned="$(sed -n 's/^ansible-core==\(.*\)$/\1/p' "$PACKAGE_ROOT/deploy/ansible/requirements.txt")"
  [[ "$("$ANSIBLE_ENV/bin/ansible-playbook" --version 2>/dev/null | head -n 1)" == "ansible-playbook [core $pinned]" ]] || die "Ansibleのversionが固定値と一致しない"
}

prepare_first_account() {
  ensure_download_packages
  download_and_verify
  ensure_original_sudo
  ensure_service_account
  cleanup
}

# 検証済み.debが同梱するガードで、このプロセスの祖先がhost.lockを保持していることをkernelの/proc/locksから確認する。
assert_host_lock_held() {
  dpkg-deb -x "$deb" "$work/pkg"
  "$work/pkg/usr/lib/codexia-bootstrap/host-lock-guard.sh"
}

# 取得・検証・導入・削除・ホスト準備は、この関数の中だけで、取得済みのhost.lock配下で実行する。
locked_work() {
  if [[ "$remove" == true ]]; then
    [[ ! -x "$PACKAGE_ROOT/host-lock-guard.sh" ]] || "$PACKAGE_ROOT/host-lock-guard.sh"
    note "codexia-bootstrap を削除する（DB・State・資格・原稿・稼働中の製品は対象外）"
    DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq codexia-bootstrap
    return
  fi
  ensure_download_packages
  download_and_verify
  assert_host_lock_held
  # ホスト変更を伴う承認は、パッケージを導入する前に済ませる（拒否したらapt/dpkgは何も変更しない）。
  ensure_original_sudo
  ensure_service_account
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$deb"
  ensure_ansible
}

# サービスアカウントがあれば、その既存host.lock（サービス所有・0600・symlink不可。無ければ同じ規約で作成）をsymlinkを辿らず開いて
# 排他取得し、保持したまま自分自身を子として実行する。稼働中の配備が保持していれば何も変えず停止する。
# アカウントが無い間は、そのアカウントで動く配備が存在し得ないため排他対象が無く、ロックなしで実行する。
run_under_host_lock() {
  python3 -I - "$SERVICE_USER" "$0" "$@" <<'PY'
import fcntl, os, pwd, signal, stat, subprocess, sys
account = pwd.getpwnam(sys.argv[1])
script, args = sys.argv[2], sys.argv[3:]
uid, gid = account.pw_uid, account.pw_gid
directory = os.path.join(account.pw_dir, ".local/state/codexia-deploy")
lock = os.path.join(directory, "host.lock")
os.setegid(gid); os.seteuid(uid)
try:
    for part in (os.path.join(account.pw_dir, ".local"), os.path.join(account.pw_dir, ".local/state"), directory):
        try:
            os.mkdir(part, 0o700)
        except FileExistsError:
            pass
    parent = os.lstat(directory)
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != uid or stat.S_IMODE(parent.st_mode) != 0o700
            or not stat.S_ISREG(info.st_mode) or (info.st_uid, stat.S_IMODE(info.st_mode)) != (uid, 0o600)):
        raise RuntimeError("host.lock の所有者・mode・種別が不正")
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except (OSError, RuntimeError) as error:
    print(f"停止: 稼働中の配備がhost.lockを保持しているか、host.lockを開けない（{error}）。変更しない", file=sys.stderr)
    raise SystemExit(2)
finally:
    os.seteuid(0); os.setegid(0)
os.set_inheritable(fd, True)
child = subprocess.Popen(["/usr/bin/bash", script, "--locked", *args], pass_fds=(fd,), env={**os.environ, "CODEXIA_HOST_LOCK_HOLDER_PID": str(os.getpid())})
for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(number, lambda received, _frame: child.send_signal(received))
raise SystemExit(child.wait())
PY
}

main() {
  exec 0</dev/null
  trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
  trap cleanup EXIT
  parse_arguments "$@"
  check_start
  if [[ "$locked" == true ]]; then
    locked_work
    return
  fi
  if [[ "$remove" == true ]] && ! getent passwd "$SERVICE_USER" >/dev/null; then
    locked_work
    return
  fi
  # 競合相手が存在し得ない初回（アカウント未作成）だけ、承認とアカウント作成をロック前に行う。以後の全処理はhost.lock配下。
  getent passwd "$SERVICE_USER" >/dev/null || [[ "$remove" == true ]] || prepare_first_account
  run_under_host_lock "$@"
  [[ "$remove" == false && "$start" == true ]] || return 0
  trap - EXIT; cleanup
  note "導入が完了した。続けて初回配備（Bootstrap）を開始する"
  exec /usr/bin/codexia-bootstrap run --repository "$repository" ${repository_id:+--repository-id "$repository_id" --owner-id "$owner_id"} "${passthrough[@]}" <"$approval_tty"
}

if [[ "${BASH_SOURCE[0]:-$0}" == "$0" ]]; then main "$@"; fi
