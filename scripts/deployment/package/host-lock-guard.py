#!/usr/bin/python3 -I
"""host.lock の保持を確認する。サービスアカウントのhost.lockが存在するなら、呼出し元の祖先プロセスが
そのinodeのFLOCKを保持していなければ拒否する（導入入口を介さないapt/dpkgの更新・削除を止める）。
アカウント・lockが未作成なら競合相手が存在しないため通す。"""
import os
import pwd
import sys

try:
    account = pwd.getpwnam("codexia")
except KeyError:
    raise SystemExit(0)
lock = os.path.join(account.pw_dir, ".local/state/codexia-deploy/host.lock")
try:
    info = os.stat(lock)
except FileNotFoundError:
    raise SystemExit(0)
target = (f"{os.major(info.st_dev):02x}:{os.minor(info.st_dev):02x}", str(info.st_ino))

ancestors, pid = set(), os.getpid()
while pid > 1:
    ancestors.add(pid)
    with open(f"/proc/{pid}/stat") as stream:
        pid = int(stream.read().rsplit(")", 1)[1].split()[1])

with open("/proc/locks") as stream:
    for line in stream:
        fields = line.split()
        if len(fields) >= 6 and fields[1] == "FLOCK" and fields[4].isdigit():
            major, minor, inode = fields[5].split(":")
            if int(fields[4]) in ancestors and (f"{int(major, 16):02x}:{int(minor, 16):02x}", inode) == target:
                raise SystemExit(0)
print("停止: host.lockを保持した導入入口（install.sh）の配下でだけ更新・削除できる。直接のapt/dpkg操作は行わない", file=sys.stderr)
raise SystemExit(1)
