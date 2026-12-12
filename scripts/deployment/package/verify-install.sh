#!/usr/bin/env bash
# 生成した.debを、開発checkout・開発依存のないクリーンなUbuntuへ、正規の導入入口（install.sh）で実導入して確認する（CIとローカルで同じ入口）。
#   verify-install.sh <image> <deb-directory> <log-directory> [expect-reject]
# expect-reject: 対象外OSで導入前に拒否されることだけを確認する。通常は26.04で、導入・排他・整合性・doctorの到達境界・削除まで確認する。
# PRのArtifactは隔離検証VM用（--isolated-vm-deb）で、Attestation検証・本番資格・本番認定を持たない。
set -euo pipefail
image="$1"; debs="$(readlink -f "$2")"; logs="$(readlink -f "$3")"; mode="${4:-install}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$logs"
body='
export DEBIAN_FRONTEND=noninteractive SUDO_USER=ops
apt-get update -qq >/dev/null
useradd --uid 2000 --create-home ops
mkdir -p /etc/codexia && : >/etc/codexia/isolated-vm
install_entry() { bash /installer/install.sh --repository example/codexia --isolated-vm-deb /pkg/*.deb --no-start "$@"; }
if [[ "$MODE" == expect-reject ]]; then
  ! install_entry --create-service-account >/logs/reject.log 2>&1
  ! dpkg-query -W codexia-bootstrap >/dev/null 2>&1
  grep -q "対象は Ubuntu 26.04 x86-64" /logs/reject.log
  # 入口を通さないdpkg/aptの直接導入も、preinstが導入前に拒否する。
  ! apt-get install -y -qq --no-install-recommends /pkg/*.deb >/logs/reject-direct.log 2>&1
  ! dpkg-query -W codexia-bootstrap >/dev/null 2>&1
  grep -q "Ubuntu 26.04 amd64 専用" /logs/reject-direct.log
  exit 0
fi
install_entry --create-service-account >/logs/install.log 2>&1
[[ "$(dpkg-query -W -f="\${db:Status-Abbrev}" codexia-bootstrap)" == "ii " ]]
dpkg --verify codexia-bootstrap
stat -c "%U %a %n" /usr/lib/codexia-bootstrap /usr/bin/codexia-bootstrap >/logs/permissions.log
[[ "$(stat -c %U /usr/lib/codexia-bootstrap)" == root ]]
pinned="$(python3 -c "import json;print(json.load(open(\"/usr/lib/codexia-bootstrap/scripts/deployment/local/prestart-pins.json\"))[\"node\"][\"version\"])")"
[[ "$(/usr/lib/codexia-bootstrap/node/bin/node --version)" == "v$pinned" ]]
# 同じ入口の再実行（更新経路）は、サービスアカウント所有のhost.lockを作成・取得して全体を実行する。
install_entry >/logs/update.log 2>&1
dpkg --verify codexia-bootstrap
# 導入入口を介さない直接のapt/dpkgによる再導入・削除は、host.lockの保持者の配下でないため拒否される。
! apt-get install -y -qq --reinstall /pkg/*.deb >/logs/direct-reinstall.log 2>&1
! apt-get remove -y -qq codexia-bootstrap >/logs/direct-remove.log 2>&1
grep -q "host.lock" /logs/direct-reinstall.log /logs/direct-remove.log
dpkg --verify codexia-bootstrap
# 稼働中の配備がhost.lockを保持している間は、更新が何も変えずに停止する。
uid="$(id -u codexia)"
lock="$(getent passwd codexia | cut -d: -f6)/.local/state/codexia-deploy/host.lock"
as_service() { setpriv --reuid="$uid" --regid="$uid" --init-groups "$@"; }
as_service flock --exclusive "$lock" sleep 10 2>/logs/holder.log &
holder=$!
for _ in $(seq 100); do
  code=0; as_service flock --nonblock -E 75 "$lock" true 2>>/logs/holder.log || code=$?
  [[ "$code" == 75 ]] && break
  sleep 0.2
done
[[ "$code" == 75 ]] || { echo "host.lockを保持できなかった（code=$code）" >&2; cat /logs/holder.log >&2; ls -la "$lock" >&2; exit 1; }
before="$(dpkg-query -W -f="\${Version}" codexia-bootstrap)"
! install_entry >/logs/locked.log 2>&1
grep -q "host.lock" /logs/locked.log
[[ "$(dpkg-query -W -f="\${Version}" codexia-bootstrap)" == "$before" ]]
wait "$holder"
install_entry >/logs/update-after-release.log 2>&1
dpkg --verify codexia-bootstrap
set +e
setpriv --reuid="$uid" --regid="$uid" --init-groups env HOME="$(getent passwd codexia | cut -d: -f6)" /usr/bin/codexia-bootstrap doctor >/logs/doctor.log 2>&1
code=$?
set -e
echo "doctor exit code: $code" >>/logs/doctor.log
# 到達境界: systemd・linger・sudoを備えるVMで、doctorの必須検査（パッケージ・実行環境・固定ツール・契約・特権・資格tmpfs）は全て成立し終了コード0となる（未収束の配備資源はPENDING）。
for id in package.integrity runtime.node runtime.npm platform.ubuntu-2604-x64 runtime.service-identity tool.ansible-playbook tool.git tool.flock tool.gh repository.contract; do
  grep -q "^\[OK\] $id:" /logs/doctor.log || { echo "doctor: $id がOKではない" >&2; cat /logs/doctor.log >&2; exit 1; }
done
[[ "$code" == 0 ]]
# systemd・logind があるため、導入入口が有効化したlingerでサービスアカウントのtmpfs実行時ディレクトリが成立する。
[[ "$(loginctl show-user codexia --property=Linger --value)" == yes ]]
for _ in $(seq 60); do [[ -d "/run/user/$uid" ]] && break; sleep 1; done
[[ -d "/run/user/$uid" ]]
service_env=(env HOME="$(getent passwd codexia | cut -d: -f6)" XDG_RUNTIME_DIR="/run/user/$uid")
set +e
setpriv --reuid="$uid" --regid="$uid" --init-groups "${service_env[@]}" /usr/bin/codexia-bootstrap doctor >/logs/doctor-systemd.log 2>&1
set -e
grep -q "^\[OK\] credential.tmpfs:" /logs/doctor-systemd.log || { echo "doctor: credential.tmpfs がOKではない" >&2; cat /logs/doctor-systemd.log >&2; exit 1; }
# 正規入口（plan）は同じ環境検査を通過し、署名済み製品配備Releaseの取得境界で停止する（実Cloudflare・実署名Releaseは使わない）。
set +e
setpriv --reuid="$uid" --regid="$uid" --init-groups "${service_env[@]}" /usr/bin/codexia-bootstrap plan --repository example/codexia --release-dir /nonexistent >/logs/plan-boundary.log 2>&1
code=$?
set -e
echo "plan exit code: $code" >>/logs/plan-boundary.log
[[ "$code" != 0 ]] && grep -q "Release" /logs/plan-boundary.log || { echo "plan が署名済みRelease取得境界で停止していない" >&2; cat /logs/plan-boundary.log >&2; exit 1; }
install_entry --remove >/logs/remove.log 2>&1
[[ ! -e /usr/lib/codexia-bootstrap && -d /home/codexia && -e "$lock" ]]
'
mounts=(-v "$debs:/pkg:ro" -v "$here:/installer:ro" -v "$logs:/logs")
if [[ "$mode" == expect-reject ]]; then
  exec docker run --rm "${mounts[@]}" -e MODE="$mode" "$image" bash -euo pipefail -c "$body"
fi
# 実機と同じ systemd（PID 1）・logind・sudo を備えた使い捨てVMとして起動し、正規入口の連続動作を確認する。
vm="codexia-verify-$$"
trap 'docker rm -f "$vm" >/dev/null 2>&1 || true' EXIT
context="$(mktemp -d)"
cat >"$context/Dockerfile" <<DOCKERFILE
FROM $image
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus sudo util-linux >/dev/null
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
DOCKERFILE
docker build -q -t "$vm" "$context" >/dev/null
docker run -d --name "$vm" --privileged --cgroupns=host --tmpfs /run --tmpfs /run/lock "${mounts[@]}" -v /sys/fs/cgroup:/sys/fs/cgroup:rw "$vm" >/dev/null
for _ in $(seq 60); do
  state="$(docker exec "$vm" systemctl is-system-running 2>/dev/null || true)"
  [[ "$state" == running || "$state" == degraded ]] && break
  sleep 1
done
[[ "$state" == running || "$state" == degraded ]] || { echo "systemd が起動しない（$state）" >&2; docker logs "$vm" >&2; exit 1; }
docker exec -e MODE="$mode" "$vm" bash -euo pipefail -c "$body"
