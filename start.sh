#!/bin/bash
# macOS 실행용: 터미널에서 ./start.sh 로 실행하면 Agent Office 서버를 띄우고 브라우저를 엽니다.
cd "$(dirname "$0")"
export PATH="$HOME/.local/node/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null; then
  echo "Node.js를 찾을 수 없습니다. Node.js 22 이상을 설치한 뒤 다시 실행하세요."
  read -n 1 -s -r -p "아무 키나 누르면 닫힙니다."
  exit 1
fi
# 직원은 이 컴퓨터에 설치되어 로그인된 Claude Code로 일한다. 없으면 고용해도 일을 못 하므로 미리 알린다.
if [ -z "$CLAUDE_EXE" ] && [ ! -x "$HOME/.local/bin/claude" ] && ! command -v claude >/dev/null; then
  echo "Claude Code를 찾을 수 없습니다."
  echo "https://claude.com/claude-code 에서 설치한 뒤, 터미널에서 claude 를 한 번 실행해 로그인하고 다시 실행하세요."
  read -n 1 -s -r -p "아무 키나 누르면 닫힙니다."
  exit 1
fi
: ${OFFICE_OPEN:=1}
export OFFICE_OPEN
# OFFICE_SUPERVISED lets the office restart itself from the admin panel: it ends with code 75 and this loop starts it again.
export OFFICE_SUPERVISED=1
while true; do
  node server.mjs
  code=$?
  if [ $code -eq 75 ]; then
    # Started again in the same window: no new browser tab, and the port may need a moment.
    export OFFICE_OPEN=0 OFFICE_RESTARTED=1
    continue
  fi
  [ $code -ne 0 ] && read -n 1 -s -r -p "오류로 종료되었습니다. 아무 키나 누르면 닫힙니다."
  break
done
