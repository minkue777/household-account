#!/bin/zsh
set -eu
cd "$(dirname "$0")"
name="가계부 결제 자동등록.shortcut"
out="$(mktemp -d ./signed-XXXXXX)"
/usr/bin/shortcuts sign --mode anyone --input "dist/$name" --output "$out/$name"
echo "서명 완료. 단축어를 추가한 뒤 실행하기 전에 iCloud 링크를 복사하세요."
/usr/bin/open "$out/$name"
