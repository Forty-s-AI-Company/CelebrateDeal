#!/usr/bin/env bash
# 開窗後立刻在背景執行，截止時間一到就自動關窗，不依賴 Claude 當時還能不能動。
# 用法：bash .claude/skills/celebratedeal-ci-batch-window/close-window-at.sh "2026-12-25 21:31"
# 提早關窗時，用 TaskStop 停掉這個背景工作（留著也無妨：已是私人就什麼都不做）。
set -u
R=Forty-s-AI-Company/CelebrateDeal
deadline=$(date -d "$1" +%s) || { echo "時間格式錯誤：$1"; exit 2; }

# 電腦睡眠時 sleep 會停住，所以分段睡、每次重看時鐘；每 10 分鐘醒一次，不會跳出視窗。
while now=$(date +%s); [ "$now" -lt "$deadline" ]; do
  left=$((deadline - now)); sleep $(( left < 600 ? left : 600 ))
done

visibility() { gh repo view "$R" --json visibility --jq .visibility 2>/dev/null; }

for attempt in 1 2 3 4 5 6; do
  v=$(visibility)
  if [ "$v" = PRIVATE ]; then echo "$(date '+%F %T') 已是私人，不用處理"; exit 0; fi
  for pr in $(gh pr list -R "$R" --state open --json number --jq '.[].number'); do
    gh pr close "$pr" -R "$R" --comment "公開窗口到截止時間，先關閉；分支保留，下一個窗口重開。"
  done
  gh workflow disable scheduled-jobs.yml -R "$R"
  gh workflow disable scheduled-jobs-heartbeat.yml -R "$R"
  gh repo edit "$R" --visibility private --accept-visibility-change-consequences
  sleep 5
  v=$(visibility)
  if [ "$v" = PRIVATE ]; then echo "$(date '+%F %T') 截止時間到，已自動轉回私人"; exit 0; fi
  echo "$(date '+%F %T') 第 $attempt 次轉私人沒有成功（目前：${v:-查不到}），60 秒後再試"
  sleep 60
done
echo "轉回私人失敗，需要人工處理"
exit 1
