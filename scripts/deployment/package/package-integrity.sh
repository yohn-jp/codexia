#!/bin/bash
# 0: configured and intact; 1: incomplete/modified; 2: cannot observe.
set -eu
export LC_ALL=C
test -x /usr/bin/dpkg-query && test -x /usr/bin/dpkg || exit 2
status=$(/usr/bin/dpkg-query -W '-f=${db:Status-Abbrev}' codexia-bootstrap) || exit 1
[[ "$status" == 'ii ' || "$status" == 'ii' ]] || exit 1
verified=$(/usr/bin/dpkg --verify codexia-bootstrap) || exit 1
test -z "$verified"
