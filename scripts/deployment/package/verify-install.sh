#!/usr/bin/env bash
# 生成した.debを、開発checkout・開発依存のないクリーンなUbuntuへ、READMEの導入手順（標準のapt＋排他のflock）と
# `sudo codexia-bootstrap run`（承認付きの起動前提の準備）で実導入・実起動して確認する（CIとローカルで同じ入口）。
#   verify-install.sh <image> <deb-directory> <log-directory> [expect-reject]
# expect-reject: 対象外OSで導入前に拒否されることだけを確認する。通常は26.04で、導入・排他・整合性・doctorの到達境界・削除まで確認する。
# PRのArtifactは隔離検証VM用で、Attestation検証・本番資格・本番認定を持たない。導入・排他・起動の契約は本番と同じ。
set -euo pipefail
image="$1"; debs="$(readlink -f "$2")"; logs="$(readlink -f "$3")"; mode="${4:-install}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$logs"
body='
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
useradd --uid 2000 --create-home ops
deb="$(ls /pkg/*.deb)"
# READMEの導入手順と同じ排他付きapt。host.lockが存在する間は、保持できなければ何も変えずに75で停止する。
locked_apt() {
  local home lock
  home="$(getent passwd codexia | cut -d: -f6 || true)"; lock="${home:-/nonexistent}/.local/state/codexia-deploy/host.lock"
  sh -c "if [ -e \"\$1\" ]; then exec 9<\"\$1\" && flock -n 9 || exit 75; fi; shift; CODEXIA_HOST_LOCK_HOLDER_PID=\$\$ exec apt-get -y -qq --no-install-recommends \"\$@\"" sh "$lock" "$@"
}
if [[ "$MODE" == expect-reject ]]; then
  ! locked_apt install "$deb" >/logs/reject.log 2>&1
  ! dpkg-query -W codexia-bootstrap >/dev/null 2>&1
  grep -q "Ubuntu 26.04 amd64 専用" /logs/reject.log
  exit 0
fi
echo "ops ALL=(ALL) NOPASSWD: ALL" >/etc/sudoers.d/ops && chmod 0440 /etc/sudoers.d/ops
locked_apt install "$deb" >/logs/install.log 2>&1
[[ "$(dpkg-query -W -f="\${db:Status-Abbrev}" codexia-bootstrap)" == "ii " ]]
dpkg --verify codexia-bootstrap
pinned="$(python3 -c "import json;print(json.load(open(\"/usr/lib/codexia-bootstrap/scripts/deployment/local/prestart-pins.json\"))[\"node\"][\"version\"])")"
[[ "$(/usr/lib/codexia-bootstrap/node/bin/node --version)" == "v$pinned" ]]
# 導入だけではホストを変えない。サービスアカウントは未作成で、sudo run が承認付きで準備する。
! getent passwd codexia >/dev/null
# 空VMからの特権起動入口: 承認（sudo.wsへの切替が必要な場合のみ。次にアカウント作成）を端末で与え、署名済み製品Releaseの取得境界まで進む。
timeout 400 python3 - >/logs/run-prepare.log 2>&1 <<PY
import os, pty, select, sys, time
answers = [("sudo.ws と入力".encode(), b"sudo.ws\n"), ("codexia と入力".encode(), b"codexia\n")]
pid, fd = pty.fork()
if pid == 0:
    os.execv("/usr/bin/setpriv", ["setpriv", "--reuid=2000", "--regid=2000", "--init-groups", "env", "HOME=/home/ops", "/usr/bin/sudo", "/usr/bin/codexia-bootstrap", "run", "--repository", "example/codexia", "--release-dir", "/nonexistent"])
output, deadline = b"", time.time() + 300
while time.time() < deadline:
    if select.select([fd], [], [], 1)[0]:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        output += chunk
        sys.stdout.buffer.write(chunk); sys.stdout.flush()
        for prompt, answer in answers:
            if prompt in output:
                os.write(fd, answer); output = output.split(prompt, 1)[1]
_, status = os.waitpid(pid, 0)
print(f"run exit code: {os.waitstatus_to_exitcode(status)}")
PY
tail -n 3 /logs/run-prepare.log
getent passwd codexia >/dev/null
! grep -q "run exit code: 0" /logs/run-prepare.log
grep -q "Release" /logs/run-prepare.log
! /usr/bin/sudo --version | head -n 1 | grep -qi "^sudo-rs"
/opt/codexia/ansible/bin/ansible-playbook --version | head -n 1
uid="$(id -u codexia)"
lock="$(getent passwd codexia | cut -d: -f6)/.local/state/codexia-deploy/host.lock"
as_service() { setpriv --reuid="$uid" --regid="$uid" --init-groups "$@"; }
as_service mkdir -p "$(dirname "$lock")"
as_service sh -c ": >>\"\$1\" && chmod 0600 \"\$1\"" sh "$lock"
# 排他を介さない直接のapt/dpkgによる再導入・削除は、host.lockの保持者でないため拒否される。
! apt-get install -y -qq --reinstall "$deb" >/logs/direct-reinstall.log 2>&1
! apt-get remove -y -qq codexia-bootstrap >/logs/direct-remove.log 2>&1
grep -q "host.lock" /logs/direct-reinstall.log /logs/direct-remove.log
dpkg --verify codexia-bootstrap
# 稼働中の配備がhost.lockを保持している間は、更新が何も変えずに停止する。
as_service flock --exclusive "$lock" sleep 10 2>/logs/holder.log &
holder=$!
for _ in $(seq 100); do
  code=0; as_service flock --nonblock -E 75 "$lock" true 2>>/logs/holder.log || code=$?
  [[ "$code" == 75 ]] && break
  sleep 0.2
done
[[ "$code" == 75 ]] || { echo "host.lockを保持できなかった（code=$code）" >&2; cat /logs/holder.log >&2; ls -la "$lock" >&2; exit 1; }
before="$(dpkg-query -W -f="\${Version}" codexia-bootstrap)"
code=0; locked_apt install --reinstall "$deb" >/logs/locked.log 2>&1 || code=$?
[[ "$code" == 75 ]]
[[ "$(dpkg-query -W -f="\${Version}" codexia-bootstrap)" == "$before" ]]
wait "$holder"
locked_apt install --reinstall "$deb" >/logs/update-after-release.log 2>&1
dpkg --verify codexia-bootstrap
# 起動前提の準備（linger）で /run/user/<uid> が成立する。
[[ "$(loginctl show-user codexia --property=Linger --value)" == yes ]]
for _ in $(seq 60); do [[ -d "/run/user/$uid" ]] && break; sleep 1; done
[[ -d "/run/user/$uid" ]]
# 到達境界: systemd・linger・sudoを備えるVMで、doctorの必須検査は全て成立し終了コード0となる（未収束の配備資源はPENDING）。
set +e
setpriv --reuid="$uid" --regid="$uid" --init-groups env HOME="$(getent passwd codexia | cut -d: -f6)" XDG_RUNTIME_DIR="/run/user/$uid" /usr/bin/codexia-bootstrap doctor >/logs/doctor.log 2>&1
code=$?
set -e
for id in package.integrity runtime.node runtime.npm platform.ubuntu-2604-x64 runtime.service-identity tool.ansible-playbook tool.git tool.flock tool.gh repository.contract credential.tmpfs; do
  grep -q "^\[OK\] $id:" /logs/doctor.log || { echo "doctor: $id がOKではない" >&2; cat /logs/doctor.log >&2; exit 1; }
done
[[ "$code" == 0 ]]
locked_apt remove codexia-bootstrap >/logs/remove.log 2>&1
[[ ! -e /usr/lib/codexia-bootstrap && -d /home/codexia && -e "$lock" ]]
'
mounts=(-v "$debs:/pkg:ro" -v "$logs:/logs")
if [[ "$mode" == expect-reject ]]; then
  exec docker run --rm "${mounts[@]}" -e MODE="$mode" "$image" bash -euo pipefail -c "$body"
fi
# 実機と同じ systemd（PID 1）・logind・sudo を備えた使い捨てVMとして起動し、導入手順の連続動作を確認する。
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
