#!/usr/bin/env bash
set -euo pipefail

# Playwright가 sudo로 실행하는 APT에도 이 설치 동안만 Ubuntu 기본 저장소를 적용한다.
sources=/etc/apt/sources.list.d/ubuntu.sources
if [[ ! -s "$sources" ]]; then
  echo "Ubuntu 기본 저장소 설정을 찾을 수 없습니다: $sources" >&2
  exit 1
fi

config=$(sudo mktemp /etc/apt/apt.conf.d/99-playwright-XXXXXXXX)
trap 'sudo rm -f -- "$config"' EXIT
sudo tee "$config" >/dev/null <<EOF
Dir::Etc::sourcelist "$sources";
Dir::Etc::sourceparts "-";
EOF

npx playwright install --with-deps "$@"
