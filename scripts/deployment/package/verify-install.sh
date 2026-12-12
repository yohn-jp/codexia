#!/usr/bin/env bash
# 生成した.debを、開発checkout・開発依存のないクリーンなUbuntuへ実導入して起動を確認する（CIとローカルで同じ入口）。
#   verify-install.sh <image> <deb-directory> <log-directory> [expect-reject]
# expect-reject: 対象外OSで導入前に拒否されることだけを確認する。通常は26.04で導入・整合性・起動・doctorの到達境界まで確認する。
set -euo pipefail
image="$1"; debs="$(readlink -f "$2")"; logs="$(readlink -f "$3")"; mode="${4:-install}"
mkdir -p "$logs"
exec docker run --rm -v "$debs:/pkg:ro" -v "$logs:/logs" -e MODE="$mode" "$image" bash -euo pipefail -c '
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
if [[ "$MODE" == expect-reject ]]; then
  apt-get install -y -qq --no-install-recommends /pkg/*.deb >/logs/reject.log 2>&1 && { echo "対象外OSで導入できた" >&2; exit 1; }
  ! dpkg-query -W codexia-bootstrap >/dev/null 2>&1
  grep -q "Ubuntu 26.04 amd64 専用" /logs/reject.log
  exit 0
fi
apt-get install -y -qq --no-install-recommends /pkg/*.deb python3 curl ca-certificates >/logs/install.log 2>&1
[[ "$(dpkg-query -W -f="\${db:Status-Abbrev}" codexia-bootstrap)" == "ii " ]]
dpkg --verify codexia-bootstrap
stat -c "%U %a %n" /usr/lib/codexia-bootstrap /usr/bin/codexia-bootstrap >/logs/permissions.log
[[ "$(stat -c %U /usr/lib/codexia-bootstrap)" == root ]]
[[ "$(/usr/lib/codexia-bootstrap/node/bin/node --version)" == "v$(python3 -c "import json;print(json.load(open(\"/usr/lib/codexia-bootstrap/scripts/deployment/local/prestart-pins.json\"))[\"node\"][\"version\"])")" ]]
/usr/lib/codexia-bootstrap/bin/gh --version >/logs/gh.log
# 導入入口が行うAnsible導入（既存のpython-env.sh）と、契約どおりのサービスアカウントを用意する。
bash /usr/lib/codexia-bootstrap/scripts/shared/python-env.sh create python3 /opt/codexia/ansible -r /usr/lib/codexia-bootstrap/deploy/ansible/requirements.txt >/logs/ansible.log 2>&1
uid="$(python3 -c "import json;print(json.load(open(\"/usr/lib/codexia-bootstrap/deploy/product-contract.json\"))[\"serviceUid\"])")"
groupadd --gid "$uid" codexia
useradd --uid "$uid" --gid "$uid" --create-home --shell /bin/bash codexia
set +e
su codexia -c "cd ~ && codexia-bootstrap doctor" >/logs/doctor.log 2>&1
code=$?
set -e
echo "doctor exit code: $code" >>/logs/doctor.log
# 到達境界: パッケージ・実行環境・固定ツールは成立し、残る要対応は構成済みVMでのみ満たせる観測（sudo・runtime dir・State）だけである。
for id in package.integrity runtime.node runtime.npm platform.ubuntu-2604-x64 runtime.service-identity tool.ansible-playbook tool.git tool.flock tool.gh repository.contract; do
  grep -q "^\[OK\] $id:" /logs/doctor.log || { echo "doctor: $id がOKではない" >&2; cat /logs/doctor.log >&2; exit 1; }
done
[[ "$code" == 2 ]]
codexia-bootstrap run --repository example/codexia >/logs/run-nonroot.log 2>&1 && exit 1 || true
apt-get remove -y -qq codexia-bootstrap >/logs/remove.log 2>&1
[[ ! -e /usr/lib/codexia-bootstrap && -d /home/codexia ]]
'
