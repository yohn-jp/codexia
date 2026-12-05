#!/usr/bin/env bash
# Pre-start preparation of an empty dedicated VM (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc, CLI-01).
#
# This is NOT a second CLI: it only provides what the one Node entry (scripts/deployment/local/bootstrap.mjs)
# needs before it can start, then stops. Everything else (Podman, rootless subuid/subgid checks, linger, secrets, PG,
# Quadlet, connector) stays owned by the R4 Ansible host/secrets/base stages the Node entry runs.
#
#   sudo bash scripts/deployment/local/prepare-host.sh --create-service-account
#
# Run it from a checkout of the exact certified main commit that you confirmed independently (see the README of this
# directory), over the independently verified SSH session. Preparation never touches sshd, authorized_keys, sudoers, the firewall,
# existing users/units/data, and it stops on any UID/GID/name collision instead of adopting or modifying it.
#
# Supply chain: every downloaded archive is checked against the SHA-256 pinned in prestart-pins.json BEFORE it is
# unpacked; pnpm comes from corepack at the exact version of package.json `packageManager` (same as the CI release jobs);
# the Ansible environment is created by scripts/shared/python-env.sh (checksum-pinned uv) from deploy/ansible/requirements.txt.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../../.." && pwd)"
pins="$script_dir/prestart-pins.json"

readonly SERVICE_USER=codexia SERVICE_ID=1001 SERVICE_HOME=/home/codexia
readonly TOOL_ROOT=/opt/codexia
readonly ANSIBLE_ENV=/opt/codexia/ansible

die() { printf '停止: %s\n' "$1" >&2; exit 2; }
note() { printf '%s\n' "$1"; }

pin() {
  python3 -c 'import functools, json, sys
value = functools.reduce(lambda node, key: node[key], sys.argv[2].split("."), json.load(open(sys.argv[1])))
print(" ".join(value) if isinstance(value, list) else value)' "$pins" "$1"
}

# Fails closed: the archive is unpacked only when its SHA-256 equals the reviewed pin.
verify_sha256() {
  local file="$1" expected="$2" actual
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "固定SHA-256の形式が不正"
  actual="$(sha256sum "$file" | cut -d' ' -f1)"
  [[ "$actual" == "$expected" ]] || die "$(basename "$file") のSHA-256が固定値と一致しない。展開しない"
}

fetch() { curl --fail --location --silent --show-error --retry 2 --connect-timeout 10 --max-time 600 "$1" --output "$2"; }

check_platform() {
  [[ "$(id -u)" == 0 ]] || die "sudo で実行する（root常駐ではなく、この準備だけ）"
  [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != root && "$SUDO_USER" != "$SERVICE_USER" ]] || die "独立認証済みの運用者アカウントから sudo で実行する（rootログイン・サービスアカウントは運用者にしない）"
  [[ "$(uname -m)" == x86_64 ]] || die "x86-64 専用"
  # shellcheck disable=SC1091
  . /etc/os-release
  [[ "${ID:-}" == ubuntu && "${VERSION_ID:-}" == 26.04 ]] || die "Ubuntu 26.04 専用（検出: ${ID:-?} ${VERSION_ID:-?}）"
}

# The service account is the process identity of the Node entry; a different owner of uid/gid 1001 or of the name is never adopted.
ensure_service_account() {
  local approve="$1" passwd_uid passwd_name group_gid group_name
  passwd_uid="$(getent passwd "$SERVICE_ID" || true)"; passwd_name="$(getent passwd "$SERVICE_USER" || true)"
  group_gid="$(getent group "$SERVICE_ID" || true)"; group_name="$(getent group "$SERVICE_USER" || true)"
  if [[ -n "$passwd_name" ]]; then
    [[ "$passwd_name" == "$SERVICE_USER:x:$SERVICE_ID:$SERVICE_ID:"*":$SERVICE_HOME:"* ]] || die "既存の $SERVICE_USER が契約（uid/gid $SERVICE_ID、home $SERVICE_HOME）と異なる。変更しない"
    note "サービスアカウント $SERVICE_USER は契約どおり存在する（変更なし）"; return
  fi
  [[ -z "$passwd_uid" && -z "$group_gid" && -z "$group_name" ]] || die "uid/gid $SERVICE_ID またはグループ名 $SERVICE_USER が他の主体に使われている。衝突を解消するまで変更しない"
  [[ "$approve" == true ]] || die "サービスアカウント $SERVICE_USER（uid/gid $SERVICE_ID）が無い。作成を承認するなら --create-service-account を付けて再実行"
  [[ ! -e "$SERVICE_HOME" ]] || die "$SERVICE_HOME が既に存在する。既存データを上書きしない"
  groupadd --gid "$SERVICE_ID" "$SERVICE_USER"
  # System-allocated rootless subordinate ID ranges (useradd allocates them for a regular account); R4 host stage verifies them.
  useradd --uid "$SERVICE_ID" --gid "$SERVICE_ID" --home-dir "$SERVICE_HOME" --create-home --shell /bin/bash "$SERVICE_USER"
  passwd --lock "$SERVICE_USER" >/dev/null
  chmod 0700 "$SERVICE_HOME"
  note "サービスアカウント $SERVICE_USER（uid/gid $SERVICE_ID）を作成した"
}

install_distribution_packages() {
  local -a want missing=()
  read -r -a want <<<"$(pin distributionPackages)"
  local package
  for package in "${want[@]}"; do dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q '^install ok installed' || missing+=("$package"); done
  ((${#missing[@]} == 0)) && { note "配布パッケージは導入済み"; return; }
  # Only missing packages are installed; installed ones are never upgraded or removed.
  NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${missing[@]}"
}

# Unpacks a verified tarball into a fresh versioned directory (never over an existing different one).
install_pinned_archive() (
  set -euo pipefail
  local name="$1" url="$2" sha="$3" destination="$4" strip="$5" work
  if [[ -d "$destination" ]]; then note "$name は導入済み（$destination）"; return; fi
  work="$(mktemp -d)"; trap 'rm -rf -- "$work"' EXIT
  fetch "$url" "$work/archive"
  verify_sha256 "$work/archive" "$sha"
  mkdir -p "$(dirname "$destination")"
  mkdir "$destination.partial"
  tar -xf "$work/archive" -C "$destination.partial" --strip-components="$strip"
  if [[ "$(id -u)" == 0 ]]; then chown -R root:root "$destination.partial"; fi
  mv "$destination.partial" "$destination"
)

install_toolchain() {
  local node_version gh_version
  node_version="$(pin node.version)"; gh_version="$(pin gh.version)"
  install_pinned_archive node "$(pin node.url)" "$(pin node.sha256)" "$TOOL_ROOT/node-v$node_version" 1
  install_pinned_archive gh "$(pin gh.url)" "$(pin gh.sha256)" "$TOOL_ROOT/gh-$gh_version" 1
  # /usr/local/bin precedes /usr/bin in the closed PATH of the Bootstrap, Ansible and the lifecycle (node >= engines.node).
  # npm and corepack stay inside the Node tree: cf-runtime resolves npm-cli.js next to process.execPath.
  for tool in node corepack; do ln -sfn "$TOOL_ROOT/node-v$node_version/bin/$tool" "/usr/local/bin/$tool"; done
  ln -sfn "$TOOL_ROOT/gh-$gh_version/bin/gh" /usr/local/bin/gh
  [[ "$("/usr/local/bin/node" --version)" == "v$node_version" ]] || die "導入したNodeのversionが固定値と一致しない"
  [[ -f "$TOOL_ROOT/node-v$node_version/lib/node_modules/npm/bin/npm-cli.js" ]] || die "Node配布物にnpm-cli.jsがない"
  local gh_reported; gh_reported="$("$TOOL_ROOT/gh-$gh_version/bin/gh" --version)"
  [[ "${gh_reported%%$'\n'*}" == "gh version $gh_version "* ]] || die "導入したghのversionが固定値と一致しない"
}

install_ansible() {
  if [[ -x "$ANSIBLE_ENV/bin/ansible-playbook" ]]; then note "Ansible環境は導入済み"; else
    bash "$repo_root/scripts/shared/python-env.sh" create python3 "$ANSIBLE_ENV" -r "$repo_root/deploy/ansible/requirements.txt"
  fi
  ln -sfn "$ANSIBLE_ENV/bin/ansible-playbook" /usr/local/bin/ansible-playbook
  local reported; reported="$(/usr/local/bin/ansible-playbook --version 2>/dev/null)"
  [[ "${reported%%$'\n'*}" == "ansible-playbook [core 2.21.6]" ]] || die "Ansibleのversionが固定値と一致しない"
}

# Hand off the exact commit through a private bundle in the service account's home.
# Never ask the service account to traverse the operator's potentially 0700 home.
clone_from_certified_bundle() (
  set -euo pipefail
  local head="$1" target="$2" staging bundle
  staging="$(mktemp -d "$(dirname "$target")/.codexia-source.XXXXXX")"
  trap 'rm -rf -- "$staging"' EXIT
  bundle="$staging/source.bundle"
  git -C "$repo_root" bundle create "$bundle" HEAD
  git -C "$repo_root" bundle verify "$bundle" >/dev/null
  [[ "$(git -C "$repo_root" rev-parse --verify HEAD)" == "$head" ]] || die "認定sourceが引渡し中に変化した"
  chmod 0600 "$bundle"
  chown -R "$SERVICE_USER:$SERVICE_USER" "$staging"
  sudo -u "$SERVICE_USER" -H git clone --quiet --no-hardlinks --no-checkout "$bundle" "$target"
  sudo -u "$SERVICE_USER" -H git -C "$target" checkout --quiet --detach "$head"
  [[ "$(sudo -u "$SERVICE_USER" -H git -C "$target" rev-parse --verify HEAD)" == "$head" ]] ||
    die "引渡したcheckoutが認定commitと異なる"
)

# The checkout the service account runs: an exact local clone of this certified commit (clean, owned by the account).
install_checkout() {
  local head target="$SERVICE_HOME/codexia" filter
  head="$(git -C "$repo_root" rev-parse --verify HEAD)"
  [[ -z "$(git -C "$repo_root" status --porcelain --untracked-files=all)" ]] || die "元のチェックアウトに未コミット/未追跡の変更がある（認定sourceと一致しない）"
  if [[ -e "$target" ]]; then
    [[ "$(sudo -u "$SERVICE_USER" -H git -C "$target" rev-parse --verify HEAD 2>/dev/null)" == "$head" ]] || die "$target が既にあり認定commitと異なる。上書きしない"
  else
    clone_from_certified_bundle "$head" "$target"
  fi
  filter="$(pin frozenInstallFilter)"
  # Same frozen, script-less install the CI release jobs use for the evidence package (@zip.js/zip.js) the entry imports.
  sudo -u "$SERVICE_USER" -H env PATH=/usr/local/bin:/usr/bin:/bin COREPACK_HOME="$SERVICE_HOME/.cache/corepack" \
    bash -c 'cd "$1" && corepack "pnpm@$2" --filter "$3" --fail-if-no-match install --prod --frozen-lockfile --ignore-scripts' _ "$target" "$(pin pnpm.version)" "$filter"
  [[ -z "$(sudo -u "$SERVICE_USER" -H git -C "$target" status --porcelain --untracked-files=all)" ]] || die "依存導入後にチェックアウトが汚れた（node_modules以外）"
  # The user manager (/run/user/<uid>, a tmpfs) is needed for XDG_RUNTIME_DIR; R4 enables the same linger idempotently.
  loginctl enable-linger "$SERVICE_USER"
}

# Both roots must be the exact same clean checkout before any R4 supervisor code is executed as root.
# The Node entry still independently verifies the signed Release and the admitted source before mutation.
verify_run_sources() {
  local operator_head service_head operator_status service_status
  operator_head="$(git -C "$repo_root" rev-parse --verify HEAD)" || die "運用者側の認定sourceを確認できない"
  [[ "$operator_head" =~ ^[0-9a-f]{40}$ ]] || die "運用者側のcommit SHAが不正"
  operator_status="$(git -C "$repo_root" status --porcelain --untracked-files=all)" || die "運用者側のGit statusを確認できない。rootで実行しない"
  [[ -z "$operator_status" ]] || die "運用者側のチェックアウトが汚れている。rootで実行しない"
  service_head="$(sudo -u "$SERVICE_USER" -H git -C "$SERVICE_HOME/codexia" rev-parse --verify HEAD)" || die "codexia側の認定sourceを確認できない"
  [[ "$operator_head" == "$service_head" ]] || die "運用者側とcodexia側のcommitが異なる。rootで実行しない"
  service_status="$(sudo -u "$SERVICE_USER" -H git -C "$SERVICE_HOME/codexia" status --porcelain --untracked-files=all)" || die "codexia側のGit statusを確認できない。rootで実行しない"
  [[ -z "$service_status" ]] || die "codexia側のチェックアウトが汚れている。rootで実行しない"
}

main() {
  if [[ "${1:-}" == --run-bootstrap ]]; then
    shift
    check_platform
    verify_run_sources
    exec /usr/bin/python3 -I "$script_dir/privilege-supervisor.py" "$@"
  fi
  local approve=false
  for argument in "$@"; do
    case "$argument" in
      --create-service-account) approve=true ;;
      *) die "未知の引数: $argument（使い方: sudo bash $0 [--create-service-account] | --run-bootstrap [Bootstrap run の引数]）" ;;
    esac
  done
  check_platform
  install_distribution_packages
  ensure_service_account "$approve"
  install_toolchain
  install_ansible
  install_checkout
  cat <<EOF
準備完了。次は運用者のSSHセッションから、サービスアカウントでBootstrapを起動する（read-only確認）:
  sudo -u $SERVICE_USER -H env XDG_RUNTIME_DIR=/run/user/$SERVICE_ID DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$SERVICE_ID/bus PATH=/usr/local/bin:/usr/bin:/bin \\
    node $SERVICE_HOME/codexia/scripts/deployment/local/bootstrap.mjs doctor
EOF
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
