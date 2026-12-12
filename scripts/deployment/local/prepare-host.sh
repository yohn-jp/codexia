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
# directory), over the independently verified SSH session. Preparation never touches sshd, authorized_keys, sudoers contents, the firewall,
# existing users/units/data, and it stops on any UID/GID/name collision instead of adopting or modifying it.
#
# Supply chain: every downloaded archive is checked against the SHA-256 pinned in prestart-pins.json BEFORE it is
# unpacked; pnpm comes from corepack at the exact version of package.json `packageManager` (same as the CI release jobs);
# the Ansible environment is created by scripts/shared/python-env.sh (checksum-pinned uv) from deploy/ansible/requirements.txt.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../../.." && pwd)"
pins="$script_dir/prestart-pins.json"

readonly SERVICE_USER=codexia
SERVICE_ID=""
SERVICE_GID=""
SERVICE_HOME=""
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

# Runtime account paths and numeric identity are read from the product contract and OS account database.
load_service_identity() {
  read -r SERVICE_ID SERVICE_GID < <(python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); print(c["serviceUid"], c["serviceGid"])' "$repo_root/deploy/product-contract.json")
  [[ "$SERVICE_ID" =~ ^[1-9][0-9]*$ && "$SERVICE_GID" =~ ^[1-9][0-9]*$ ]] || die "product-contract.json の service uid/gid が不正"
  local account
  account="$(getent passwd "$SERVICE_USER" || true)"
  if [[ -n "$account" ]]; then
    local name _ uid gid _ home _
    IFS=: read -r name _ uid gid _ home _ <<<"$account"
    [[ "$name" == "$SERVICE_USER" && "$uid" == "$SERVICE_ID" && "$gid" == "$SERVICE_GID" && "$home" == /* ]] || die "既存のサービスアカウントが product-contract.json と一致しない。変更しない"
    SERVICE_HOME="$home"
  fi
}

check_platform() {
  [[ "$(id -u)" == 0 ]] || die "sudo で実行する（root常駐ではなく、この準備だけ）"
  [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != root && "$SUDO_USER" != "$SERVICE_USER" ]] || die "独立認証済みの運用者アカウントから sudo で実行する（rootログイン・サービスアカウントは運用者にしない）"
  [[ "$(uname -m)" == x86_64 ]] || die "x86-64 専用"
  # shellcheck disable=SC1091
  . /etc/os-release
  [[ "${ID:-}" == ubuntu && "${VERSION_ID:-}" == 26.04 ]] || die "Ubuntu 26.04 専用（検出: ${ID:-?} ${VERSION_ID:-?}）"
}

# The service account is the process identity of the Node entry; a different owner of the contract UID/GID or canonical name is never adopted.
ensure_service_account() {
  local approve="$1" passwd_uid passwd_name group_gid group_name
  load_service_identity
  passwd_uid="$(getent passwd "$SERVICE_ID" || true)"; passwd_name="$(getent passwd "$SERVICE_USER" || true)"
  group_gid="$(getent group "$SERVICE_ID" || true)"; group_name="$(getent group "$SERVICE_USER" || true)"
  if [[ -n "$passwd_name" ]]; then
    local existing_name _ existing_uid existing_gid _ existing_home _
    IFS=: read -r existing_name _ existing_uid existing_gid _ existing_home _ <<<"$passwd_name"
    [[ "$existing_name" == "$SERVICE_USER" && "$existing_uid" == "$SERVICE_ID" && "$existing_gid" == "$SERVICE_GID" && "$existing_home" == /* ]] || die "既存の $SERVICE_USER が product-contract.json の uid/gid と異なる。変更しない"
    SERVICE_HOME="$existing_home"
    note "サービスアカウント $SERVICE_USER は契約どおり存在する（変更なし）"; return
  fi
  [[ -z "$passwd_uid" && -z "$group_gid" && -z "$group_name" ]] || die "product-contract.json の uid/gid またはグループ名 $SERVICE_USER が他の主体に使われている。衝突を解消するまで変更しない"
  [[ "$approve" == true ]] || die "サービスアカウント $SERVICE_USER（uid/gid $SERVICE_ID/$SERVICE_GID）が無い。作成を承認するなら --create-service-account を付けて再実行"
  local home_base initial_home
  home_base="$(useradd -D | sed -n 's/^HOME=//p')"
  [[ "$home_base" == /* ]] || die "useradd の HOME base を確認できない"
  initial_home="$home_base/$SERVICE_USER"
  [[ ! -e "$initial_home" ]] || die "$initial_home が既に存在する。既存データを上書きしない"
  groupadd --gid "$SERVICE_GID" "$SERVICE_USER"
  # System-allocated rootless subordinate ID ranges (useradd allocates them for a regular account); R4 host stage verifies them.
  useradd --uid "$SERVICE_ID" --gid "$SERVICE_GID" --home-dir "$initial_home" --create-home --shell /bin/bash "$SERVICE_USER"
  passwd --lock "$SERVICE_USER" >/dev/null
  SERVICE_HOME="$(getent passwd "$SERVICE_USER" | cut -d: -f6)"
  [[ "$SERVICE_HOME" == /* ]] || die "作成したサービスアカウントの HOME を確認できない"
  chmod 0700 "$SERVICE_HOME"
  note "サービスアカウント $SERVICE_USER（uid/gid $SERVICE_ID/$SERVICE_GID）を作成した"
}

# R4's temporary privilege lease is a sudoers fragment with `NOTAFTER`, which sudo-rs (the Ubuntu 26.04 default `sudo`) rejects
# as unsupported. The original sudo (sudo.ws) is a separate alternative of the same `sudo`/`visudo` pair. Switching needs the
# operator's explicit approval; nothing is switched or removed otherwise, and sudo-rs stays installed.
sudo_is_rs() { [[ "$(/usr/bin/sudo --version 2>/dev/null | head -n 1)" == sudo-rs* ]]; }

ensure_original_sudo() {
  local approve="$1"
  sudo_is_rs || { note "sudo は期限付きsudoersに対応する実装（sudo.ws）"; return; }
  [[ "$approve" == true ]] || die "既定のsudoがsudo-rsで、R4の一時sudoers（NOTAFTER）を扱えない。既定をsudo.wsへ切り替えるなら --switch-sudo-ws を付けて再実行する（何も変更していない）"
  [[ -x /usr/bin/sudo.ws && -x /usr/sbin/visudo.ws ]] || NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends sudo
  [[ -x /usr/bin/sudo.ws && -x /usr/sbin/visudo.ws ]] || die "sudo.ws を導入できない。切り替えない"
  update-alternatives --set sudo /usr/bin/sudo.ws >/dev/null
  ! sudo_is_rs && [[ "$(readlink -f /usr/sbin/visudo)" == /usr/sbin/visudo.ws ]] || die "sudo.ws への切替を確認できない。運用者が update-alternatives --display sudo を確認する"
  note "既定の sudo を sudo.ws に切り替えた"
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
# Unpacking happens in a private staging directory beside the destination (same filesystem, unique name) and is published
# with one atomic rename, so a failed/interrupted run leaves neither a half-installed destination nor a residue that blocks
# the retry. A pre-existing retired fixed "<destination>.partial" is never deleted (its provenance cannot be proven): it is
# renamed to a unique "<destination>.partial.preserved.*" name, so the retry proceeds and nothing is lost.
install_pinned_archive() (
  set -euo pipefail
  local name="$1" url="$2" sha="$3" destination="$4" strip="$5" work staging=""
  if [[ -d "$destination" ]]; then note "$name は導入済み（$destination）"; return; fi
  work="$(mktemp -d)"
  cleanup() { rm -rf -- "$work" ${staging:+"$staging"}; }
  trap cleanup EXIT
  trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP
  fetch "$url" "$work/archive"
  verify_sha256 "$work/archive" "$sha"
  mkdir -p "$(dirname "$destination")"
  if [[ -e "$destination.partial" || -L "$destination.partial" ]]; then
    local preserved; preserved="$(mktemp -d "$destination.partial.preserved.XXXXXX")"
    if ! mv -T -- "$destination.partial" "$preserved/legacy"; then
      rmdir -- "$preserved"
      die "既存の $destination.partial を保全できないため停止した"
    fi
    note "既存の $destination.partial は削除せず $preserved/legacy へ退避した"
  fi
  staging="$(mktemp -d "$destination.partial.XXXXXX")"
  tar -xf "$work/archive" -C "$staging" --strip-components="$strip"
  if [[ "$(id -u)" == 0 ]]; then chown -R root:root "$staging"; fi
  chmod 0755 "$staging"
  mv -T "$staging" "$destination"
  staging=""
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

# The operator's checkout is owned by the operator, so root must not run Git on it (Git's ownership guard refuses, and
# safe.directory must never be loosened). Read-only Git queries and bundle creation run as the checkout owner instead.
operator_git() {
  local owner
  owner="$(stat -c %u "$repo_root")" || die "認定 checkout の所有者を確認できない"
  if [[ "$owner" == 0 || "$(id -u)" != 0 ]]; then git -C "$repo_root" "$@"; else
    sudo -u "#$owner" -H /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 git -C "$repo_root" "$@"
  fi
}

# The owner verifies the root-written bundle (the owner's Git cannot read stdin for incremental bundles). It only holds
# the owner's own public source; the root-owned file and directory cannot be replaced by anyone else.
verify_bundle() {
  chmod 0755 "$1"; chmod 0644 "$1/source.bundle"
  operator_git bundle verify "$1/source.bundle" >/dev/null
}

# Hand off the exact commit through a private bundle in the service account's home.
# Never ask the service account to traverse the operator's potentially 0700 home.
trusted_checkout_origin() {
  local origin
  origin="$(operator_git remote get-url origin)" || die "認定 checkout の origin を確認できない"
  repository_from_origin "$origin" >/dev/null
  printf '%s\n' "$origin"
}

repository_from_origin() {
  local origin="$1" repository
  case "$origin" in
    https://github.com/*) repository="${origin#https://github.com/}" ;;
    ssh://git@github.com/*) repository="${origin#ssh://git@github.com/}" ;;
    git@github.com:*) repository="${origin#git@github.com:}" ;;
    *) die "認定 checkout の origin は資格を含まない GitHub URL である必要がある" ;;
  esac
  repository="${repository%.git}"
  [[ "$repository" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/codexia$ ]] || die "認定 checkout の origin repository が Codexia ではない"
  printf '%s\n' "$repository"
}

clone_from_certified_bundle() (
  set -euo pipefail
  local head="$1" target="$2" staging bundle="" origin
  origin="$(trusted_checkout_origin)"
  staging="$(mktemp -d /tmp/codexia-source.XXXXXX)"
  trap 'if [[ -n "$bundle" ]]; then sudo -u "$SERVICE_USER" -H rm -f -- "$bundle"; fi; rm -rf -- "$staging"' EXIT
  operator_git bundle create - HEAD > "$staging/source.bundle"
  verify_bundle "$staging"
  [[ "$(operator_git rev-parse --verify HEAD)" == "$head" ]] || die "認定sourceが引渡し中に変化した"
  bundle="$(sudo -u "$SERVICE_USER" -H mktemp "$(dirname "$target")/.codexia-source.XXXXXX")"
  sudo -u "$SERVICE_USER" -H tee "$bundle" < "$staging/source.bundle" >/dev/null
  sudo -u "$SERVICE_USER" -H git clone --quiet --no-hardlinks --no-checkout "$bundle" "$target"
  sudo -u "$SERVICE_USER" -H git -C "$target" checkout --quiet --detach "$head"
  sudo -u "$SERVICE_USER" -H git -C "$target" remote set-url origin "$origin"
  [[ "$(sudo -u "$SERVICE_USER" -H git -C "$target" rev-parse --verify HEAD)" == "$head" ]] ||
    die "引渡したcheckoutが認定commitと異なる"
)

# Reuse existing certified Git objects and hand over only commits newer than its current HEAD.
update_from_certified_bundle() (
  set -euo pipefail
  local base="$1" target="$2" head="$3" bundle="$4" base_head origin staging
  origin="$(trusted_checkout_origin)"
  sudo -u "$SERVICE_USER" -H git clone --quiet --local --no-hardlinks --no-checkout "$base" "$target"
  if ! sudo -u "$SERVICE_USER" -H git -C "$target" cat-file -e "$head^{commit}" 2>/dev/null; then
    base_head="$(sudo -u "$SERVICE_USER" -H git -C "$base" rev-parse --verify HEAD)"
    staging="$(mktemp -d /tmp/codexia-source.XXXXXX)"
    trap 'rm -rf -- "$staging"' EXIT
    operator_git bundle create - HEAD "^$base_head" > "$staging/source.bundle"
    verify_bundle "$staging"
    sudo -u "$SERVICE_USER" -H bash -c 'umask 077; set -o noclobber; cat > "$1"' _ "$bundle" < "$staging/source.bundle"
    sudo -u "$SERVICE_USER" -H git -C "$target" fetch --quiet "$bundle" "$head"
  fi
  [[ "$(operator_git rev-parse --verify HEAD)" == "$head" ]] || die "認定sourceが更新引渡し中に変化した"
  sudo -u "$SERVICE_USER" -H git -C "$target" checkout --quiet --detach "$head"
  sudo -u "$SERVICE_USER" -H git -C "$target" remote set-url origin "$origin"
  [[ "$(sudo -u "$SERVICE_USER" -H git -C "$target" rev-parse --verify HEAD)" == "$head" ]] || die "更新checkoutが認定commitと異なる"
)

# The checkout the service account runs: an exact local clone of this certified commit (clean, owned by the account).
install_frozen_dependencies() {
  local target="$1" filter status
  filter="$(pin frozenInstallFilter)"
  # Same frozen, script-less install the CI release jobs use for the evidence package (@zip.js/zip.js) the entry imports.
  sudo -u "$SERVICE_USER" -H env PATH=/usr/local/bin:/usr/bin:/bin COREPACK_HOME="$SERVICE_HOME/.cache/corepack" \
    bash -c 'cd "$1" && corepack "pnpm@$2" --filter "$3" --fail-if-no-match install --prod --frozen-lockfile --ignore-scripts' _ "$target" "$(pin pnpm.version)" "$filter"
  status="$(sudo -u "$SERVICE_USER" -H git -C "$target" status --porcelain --untracked-files=all)" || die "依存導入後の Git status を確認できない"
  [[ -z "$status" ]] || die "依存導入後にチェックアウトが汚れた（node_modules以外）"
}

# Keep the previously usable checkout until a complete candidate is ready. Restore it if the atomic path replacement fails.
activate_checkout() {
  local candidate="$1" target="$2"
  /usr/bin/python3 -I "$script_dir/checkout-lock-exec.py" --exchange "$candidate" "$target" "$SERVICE_ID" "$SERVICE_GID"
}

install_launcher() (
  local head="$1" authority="$TOOL_ROOT/bootstrap-authority" staging link command
  install -d -m 0755 "$authority" || exit 2
  if [[ ! -L /usr/local/bin/codexia-bootstrap && -f "$authority/current/source" ]] &&
      cmp -s "$script_dir/bootstrap-launcher.sh" /usr/local/bin/codexia-bootstrap &&
      cmp -s <(printf '%s\0%s\0' "$repo_root" "$head") "$authority/current/source"; then
    return
  fi
  staging="$(mktemp -d "$authority/source.XXXXXX")" || exit 2
  trap 'rm -f -- "${link:-}" "${command:-}"' EXIT
  chmod 0755 "$staging" || exit 2
  install -D -m 0644 "$repo_root/deploy/product-contract.json" "$staging/deploy/product-contract.json" || exit 2
  install -D -m 0644 "$script_dir/privilege-supervisor.py" "$staging/scripts/deployment/local/privilege-supervisor.py" || exit 2
  printf '%s\0%s\0' "$repo_root" "$head" > "$staging/source" || exit 2
  chmod 0600 "$staging/source" || exit 2
  command="$(mktemp /usr/local/bin/.codexia-bootstrap.XXXXXX)" || exit 2
  install -m 0755 "$script_dir/bootstrap-launcher.sh" "$command" || exit 2
  link="$authority/.current.${staging##*.}"
  ln -s -- "${staging##*/}" "$link" || exit 2
  mv -Tf -- "$command" /usr/local/bin/codexia-bootstrap || exit 2
  mv -Tf -- "$link" "$authority/current"
)

install_checkout_locked() (
  local head target="$SERVICE_HOME/codexia" staging candidate origin target_origin target_repository status
  staging=""
  preserve_staging=false
  trap 'if [[ -n "$staging" && -d "$staging" ]]; then if [[ "$preserve_staging" == true ]]; then printf "停止: 旧checkoutを保全した作業領域: %s\\n" "$staging" >&2; else sudo -u "$SERVICE_USER" -H rm -rf -- "$staging"; fi; fi' EXIT
  head="$(operator_git rev-parse --verify HEAD)"
  status="$(operator_git status --porcelain --untracked-files=all)" || die "運用者側 checkout の Git status を確認できない"
  [[ -z "$status" ]] || die "元のチェックアウトに未コミット/未追跡の変更がある（認定sourceと一致しない）"
  if [[ -e "$target" ]]; then
    [[ ! -L "$target" && ! -L "$target/.git" && -d "$target/.git" ]] || die "既存 checkout が通常の Git 作業ツリーではない。変更しない"
    [[ "$(stat -c %u "$target")" == "$SERVICE_ID" ]] || die "既存 checkout の所有者がサービスアカウントではない。変更しない"
    [[ "$(sudo -u "$SERVICE_USER" -H git -C "$target" rev-parse --show-toplevel 2>/dev/null)" == "$target" ]] || die "既存 checkout の repository root を確認できない。変更しない"
    status="$(sudo -u "$SERVICE_USER" -H git -C "$target" status --porcelain --untracked-files=all)" || die "既存 checkout の Git status を確認できない。変更しない"
    [[ -z "$status" ]] || die "既存 checkout が dirty。変更しない"
    origin="$(trusted_checkout_origin)"
    target_origin="$(sudo -u "$SERVICE_USER" -H git -C "$target" remote get-url origin 2>/dev/null)" || die "既存 checkout の origin を確認できない。変更しない"
    target_repository="$(repository_from_origin "$target_origin")" || die "既存 checkout の origin が GitHub Codexia ではない。変更しない"
    [[ "$target_repository" == "$(repository_from_origin "$origin")" ]] || die "既存 checkout と認定 source の repository identity が異なる。変更しない"
    if [[ "$(sudo -u "$SERVICE_USER" -H git -C "$target" rev-parse --verify HEAD 2>/dev/null)" == "$head" ]]; then
      if [[ ! -f "$target/scripts/ci/evidence/node_modules/@zip.js/zip.js/package.json" ||
            ! -f "$target/scripts/ci/evidence/node_modules/@clack/prompts/package.json" ]]; then
        install_frozen_dependencies "$target"
      fi
    else
      staging="$(sudo -u "$SERVICE_USER" -H mktemp -d "$SERVICE_HOME/.codexia-source-update.XXXXXX")"
      candidate="$staging/candidate"
      update_from_certified_bundle "$target" "$candidate" "$head" "$staging/source.bundle"
      install_frozen_dependencies "$candidate"
      [[ "$(sudo -u "$SERVICE_USER" -H git -C "$candidate" rev-parse --verify HEAD)" == "$head" ]] || die "更新候補の認定commitが一致しない。旧checkoutを維持する"
      status="$(sudo -u "$SERVICE_USER" -H git -C "$candidate" status --porcelain --untracked-files=all)" || die "更新候補の Git status を確認できない。旧checkoutを維持する"
      [[ -z "$status" ]] || die "更新候補が dirty。旧checkoutを維持する"
      activate_checkout "$candidate" "$target"
      [[ "$(sudo -u "$SERVICE_USER" -H git -C "$target" rev-parse --verify HEAD)" == "$head" ]] || {
        activate_checkout "$candidate" "$target" || { preserve_staging=true; die "checkout検証とrollbackに失敗。作業領域を保全する"; }
        die "checkout切替後の確認に失敗。旧checkoutを復元した"
      }
      if ! install_launcher "$head"; then
        activate_checkout "$candidate" "$target" || { preserve_staging=true; die "共通起動導線の更新と rollback に失敗。作業領域を保全する"; }
        die "共通起動導線を更新できない。旧checkoutを復元した"
      fi
      sudo -u "$SERVICE_USER" -H rm -rf -- "$candidate" "$staging"
      staging=""
    fi
  else
    clone_from_certified_bundle "$head" "$target"
    install_frozen_dependencies "$target"
  fi
  install_launcher "$head"
  # The user manager (/run/user/<uid>, a tmpfs) is needed for XDG_RUNTIME_DIR; R4 enables the same linger idempotently.
  if [[ "$(loginctl show-user "$SERVICE_USER" --property=Linger --value 2>/dev/null || true)" != yes ]]; then loginctl enable-linger "$SERVICE_USER"; fi
)

install_checkout() {
  if [[ "${CODEXIA_HOST_LOCK_HELD:-}" == true ]]; then install_checkout_locked; return; fi
  local lockdir="$SERVICE_HOME/.local/state/codexia-deploy" lock="$SERVICE_HOME/.local/state/codexia-deploy/host.lock"
  sudo -u "$SERVICE_USER" -H bash -c 'umask 077; mkdir -p "$1"' _ "$lockdir"
  # The lock holder runs as a child so that the completion notice is reached only after it succeeded.
  # The host lock descriptor lives in the child (python, then bash) and is released when that child exits.
  local status=0
  /usr/bin/python3 -I "$script_dir/checkout-lock-exec.py" "$lock" "$SERVICE_ID" "$SERVICE_GID" "$BASH_SOURCE" || status=$?
  ((status == 0)) || exit "$status"
}

# Both roots must be the exact same clean checkout before any R4 supervisor code is executed as root.
# The Node entry still independently verifies the signed Release and the admitted source before mutation.
verify_run_sources() {
  local operator_head service_head operator_status service_status
  [[ -n "$SERVICE_HOME" ]] || die "サービスアカウントの HOME を確認できない。事前準備を先に実行する"
  operator_head="$(operator_git rev-parse --verify HEAD)" || die "運用者側の認定sourceを確認できない"
  [[ "$operator_head" =~ ^[0-9a-f]{40}$ ]] || die "運用者側のcommit SHAが不正"
  operator_status="$(operator_git status --porcelain --untracked-files=all)" || die "運用者側のGit statusを確認できない。rootで実行しない"
  [[ -z "$operator_status" ]] || die "運用者側のチェックアウトが汚れている。rootで実行しない"
  service_head="$(sudo -u "$SERVICE_USER" -H git -C "$SERVICE_HOME/codexia" rev-parse --verify HEAD)" || die "codexia側の認定sourceを確認できない"
  [[ "$operator_head" == "$service_head" ]] || die "運用者側とcodexia側のcommitが異なる。rootで実行しない"
  service_status="$(sudo -u "$SERVICE_USER" -H git -C "$SERVICE_HOME/codexia" status --porcelain --untracked-files=all)" || die "codexia側のGit statusを確認できない。rootで実行しない"
  [[ -z "$service_status" ]] || die "codexia側のチェックアウトが汚れている。rootで実行しない"
}

main() {
  if [[ "${1:-}" == --internal-install-checkout ]]; then
    [[ "${CODEXIA_HOST_LOCK_HELD:-}" == true && "$(id -u)" == 0 ]] || die "内部 checkout 更新は取得済み host lock の下でのみ実行する"
    load_service_identity
    install_checkout_locked
    return 0
  fi
  if [[ "${1:-}" == --run-bootstrap ]]; then
    shift
    check_platform
    load_service_identity
    verify_run_sources
    exec /usr/bin/python3 -I "$script_dir/privilege-supervisor.py" "$@"
  fi
  local approve=false installer_continues=false approve_sudo=false
  for argument in "$@"; do
    case "$argument" in
      --create-service-account) approve=true ;;
      --switch-sudo-ws) approve_sudo=true ;;
      # Internal: install.sh starts the run right after this script, so the manual next-step notice is not printed.
      --installer-continues) installer_continues=true ;;
      *) die "未知の引数: $argument（使い方: sudo bash $0 [--create-service-account] [--switch-sudo-ws] | --run-bootstrap [Bootstrap run の引数]）" ;;
    esac
  done
  check_platform
  load_service_identity
  ensure_original_sudo "$approve_sudo"
  install_distribution_packages
  ensure_service_account "$approve"
  install_toolchain
  install_ansible
  install_checkout
  if [[ "$installer_continues" == true ]]; then return 0; fi
  cat <<EOF
準備完了。次は運用者のSSHセッションから、サービスアカウントでBootstrapを起動する（read-only確認）:
  sudo -u $SERVICE_USER -H /usr/local/bin/codexia-bootstrap doctor
初回配備を開始する: sudo /usr/local/bin/codexia-bootstrap run --release-tag <tag>
EOF
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
