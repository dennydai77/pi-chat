#!/bin/zsh
# 點兩下開啟 AI 助理：啟動頁面與 pi-chat 後端，並用瀏覽器打開。關閉這個視窗即結束。
cd "${0:A:h}" || exit 1

# 從 Finder 開啟時不會載入 .zshrc，自己找 node 與 pi（nvm、Homebrew）
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

for cmd in node pi; do
  if ! command -v $cmd >/dev/null 2>&1; then
    echo "找不到 $cmd，請先安裝。"
    read -k1 "?按任意鍵關閉…"
    exit 1
  fi
done

node examples/ai-assistant/start.mjs
status=$?
if [ $status -ne 0 ]; then
  read -k1 "?按任意鍵關閉…"
fi
exit $status
