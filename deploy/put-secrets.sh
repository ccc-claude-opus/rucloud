#!/usr/bin/env bash
# 把 secrets 檔裡的密鑰設給 rucloud.cc 上的應用（對應 wrangler secret put）。在自己的電腦上執行：
#
#   deploy/put-secrets.sh <應用> <secrets 檔> [名稱...]
#
#   <secrets 檔>  一行一個 NAME=值（# 開頭是註解；值不會印出來）
#   [名稱...]     只設這幾個；省略就全部設
#
# 例：deploy/put-secrets.sh rupm ~/.config/rupm/server-secrets.env GITHUB_TOKEN
# 應用會自動重新載入，不必重新部署。環境變數 RUCLOUD_HOST、RUCLOUD_SSH_KEY 同 upload-site.sh。
set -euo pipefail

HOST="${RUCLOUD_HOST:-service@139.162.90.34}"
KEY="${RUCLOUD_SSH_KEY:-$HOME/.ssh/claude_rucloud_service}"

die() { printf '錯誤：%s\n' "$*" >&2; exit 1; }
say() { printf '\033[1m==> %s\033[0m\n' "$*"; }

[ $# -ge 2 ] || { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
APP="$1"; FILE="$2"; shift 2
[ -f "$FILE" ] || die "找不到 ${FILE}"
command -v rucloud >/dev/null || die "找不到 rucloud：先執行 cargo install rucloud"
[ -f "$KEY" ] || die "找不到 SSH 金鑰 ${KEY}（用 RUCLOUD_SSH_KEY 指定）"
SSH=(ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=15)

# 讀 secrets 檔（只取 NAME=值 的行）
NAMES=()
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|'#'*) continue ;; esac
  n="${line%%=*}"
  printf '%s' "$n" | grep -Eq '^[A-Za-z_][A-Za-z0-9_]*$' || continue
  if [ $# -eq 0 ] || printf '%s\n' "$@" | grep -qx "$n"; then NAMES+=("$n"); fi
done < "$FILE"
for want in "$@"; do
  printf '%s\n' "${NAMES[@]:-}" | grep -qx "$want" || die "${FILE} 裡沒有 ${want}"
done
[ ${#NAMES[@]} -gt 0 ] || die "${FILE} 裡沒有 NAME=值 的行"

TMP="$(mktemp -d)"
SOCK="$TMP/ssh.sock"
cleanup() {
  [ -S "$SOCK" ] && ssh -S "$SOCK" -O exit "$HOST" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

say "連線到 ${HOST}"
PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
"${SSH[@]}" -f -N -M -S "$SOCK" -o ExitOnForwardFailure=yes -L "$PORT:127.0.0.1:8799" "$HOST" \
  || die "SSH 連不上 ${HOST}"
RUCLOUD_ADMIN_TOKEN="$("${SSH[@]}" "$HOST" 'cat ~/state/admin-token')" || die "讀不到主機上的管理 token"
export RUCLOUD_ADMIN_TOKEN
ADMIN="http://127.0.0.1:$PORT"

for n in "${NAMES[@]}"; do
  # 取最後一個同名的行，去掉 NAME= 與行尾的 \r
  v="$(grep -E "^${n}=" "$FILE" | tail -1)"; v="${v#*=}"; v="${v%$'\r'}"
  [ -n "$v" ] || die "${n} 的值是空的"
  printf '%s' "$v" | rucloud secret put "$APP" "$n" --admin "$ADMIN" >/dev/null || die "設定 ${n} 失敗"
  say "已設定 ${APP} 的 ${n}"
done
say "${APP} 目前的密鑰："
rucloud secret list "$APP" --admin "$ADMIN"
