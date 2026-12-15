#!/usr/bin/env bash
# 把一個網站上傳到 rucloud.cc（Linode 主機上 service 帳號跑的 rucloud）。在自己的電腦上執行：
#
#   deploy/upload-site.sh <資料夾> [名稱]
#
#   <資料夾>  有 wrangler.jsonc / wrangler.json / wrangler.toml：照原樣部署（Worker、D1… 都可以）
#             只有 index.html 之類的靜態檔案：自動當成純靜態網站，不必寫 wrangler 設定
#   [名稱]    網址是 https://<名稱>.rucloud.cc/；預設用 wrangler 設定的 name，沒有的話用資料夾名稱
#
# 主機上沒有這個應用就新增，有的話就部署新版本（不停機、資料保留）。
# 不會蓋掉 rucloud.toml 裡的應用（chat、myshop…）：名稱撞到那些會直接拒絕。
#
# 需要：rucloud（cargo install rucloud）、能用 SSH 金鑰登入 service 帳號。
# 可以用環境變數改：
#   RUCLOUD_HOST     預設 service@139.162.90.34
#   RUCLOUD_SSH_KEY  預設 ~/.ssh/claude_rucloud_service
#   RUCLOUD_DOMAIN   預設 rucloud.cc
set -euo pipefail

HOST="${RUCLOUD_HOST:-service@139.162.90.34}"
KEY="${RUCLOUD_SSH_KEY:-$HOME/.ssh/claude_rucloud_service}"
DOMAIN="${RUCLOUD_DOMAIN:-rucloud.cc}"

die() { printf '錯誤：%s\n' "$*" >&2; exit 1; }
say() { printf '\033[1m==> %s\033[0m\n' "$*"; }

[ $# -ge 1 ] && [ $# -le 2 ] || { sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
DIR="$(cd "$1" 2>/dev/null && pwd)" || die "找不到資料夾 $1"
command -v rucloud >/dev/null || die "找不到 rucloud：先執行 cargo install rucloud"
command -v python3 >/dev/null || die "需要 python3"
[ -f "$KEY" ] || die "找不到 SSH 金鑰 ${KEY}（用 RUCLOUD_SSH_KEY 指定）"
SSH=(ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=15)

TMP="$(mktemp -d)"
SOCK="$TMP/ssh.sock"
cleanup() {
  [ -S "$SOCK" ] && ssh -S "$SOCK" -O exit "$HOST" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

# ---------- 要部署的資料夾與名稱 ----------
has_wrangler=0
for f in wrangler.jsonc wrangler.json wrangler.toml; do [ -f "$DIR/$f" ] && has_wrangler=1; done
NAME="${2:-}"
if [ -z "$NAME" ] && [ "$has_wrangler" -eq 1 ]; then
  NAME="$(python3 - "$DIR" <<'EOF'
import json, re, sys, pathlib
d = pathlib.Path(sys.argv[1])
for f in ("wrangler.jsonc", "wrangler.json"):
    p = d / f
    if p.exists():
        text = re.sub(r"^\s*//.*$", "", p.read_text(), flags=re.M)
        m = re.search(r'"name"\s*:\s*"([^"]+)"', text)
        print(m.group(1) if m else "")
        sys.exit()
p = d / "wrangler.toml"
m = re.search(r'^name\s*=\s*"([^"]+)"', p.read_text(), flags=re.M) if p.exists() else None
print(m.group(1) if m else "")
EOF
)"
fi
NAME="${NAME:-$(basename "$DIR")}"
NAME="$(printf '%s' "$NAME" | tr 'A-Z_' 'a-z-')"
printf '%s' "$NAME" | grep -Eq '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$' \
  || die "名稱 $NAME 不能當網域：只能有小寫英文、數字與 -（用第二個參數指定名稱）"
case "$NAME" in gen-*) die "gen- 開頭的名稱保留給 app-builder 產生的專案" ;; esac

if [ "$has_wrangler" -eq 1 ]; then
  SRC="$DIR"
else
  # 純靜態網站：包一層只有 assets 的 wrangler 設定（不啟動 Node，由 rucloud 直接回應檔案）
  [ -f "$DIR/index.html" ] || die "$DIR 沒有 wrangler 設定，也沒有 index.html"
  SRC="$TMP/site"
  mkdir -p "$SRC"
  cp -R "$DIR" "$SRC/public"
  rm -rf "$SRC/public/.git"
  printf '{ "name": "%s", "compatibility_date": "2025-11-01", "assets": { "directory": "./public" } }\n' "$NAME" > "$SRC/wrangler.jsonc"
fi

# ---------- 連到主機的管理 API（只聽主機的 127.0.0.1，用 SSH 通道） ----------
say "連線到 $HOST"
PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
"${SSH[@]}" -f -N -M -S "$SOCK" -o ExitOnForwardFailure=yes -L "$PORT:127.0.0.1:8799" "$HOST" \
  || die "SSH 連不上 $HOST"
RUCLOUD_ADMIN_TOKEN="$("${SSH[@]}" "$HOST" 'cat ~/state/admin-token')" || die "讀不到主機上的管理 token"
export RUCLOUD_ADMIN_TOKEN
ADMIN="http://127.0.0.1:$PORT"

# 名稱撞到 rucloud.toml 裡的應用就拒絕，免得蓋掉
KIND="$(curl -fsS -H "Authorization: Bearer $RUCLOUD_ADMIN_TOKEN" "$ADMIN/apps" | python3 -c '
import json, sys
name = sys.argv[1]
for a in json.load(sys.stdin):
    if a["name"] == name:
        print(a.get("kind") or ("dynamic" if a.get("dynamic") else "config"))
        break
' "$NAME")" || die "讀不到主機上的應用清單"
case "$KIND" in
  config) die "$NAME 是主機設定檔裡的應用，不能用這個腳本覆蓋（換一個名稱）" ;;
  dynamic) die "$NAME 是 app-builder 產生的專案，不能用這個腳本覆蓋" ;;
  managed) say "更新 ${NAME}（之前上傳過）" ;;
  *) say "新增 $NAME" ;;
esac

# ---------- 部署 ----------
rucloud deploy "$SRC" --app "$NAME" --admin "$ADMIN" -m "upload-site.sh：$(basename "$DIR")" >/dev/null

# 第一次連 HTTPS 時主機才申請憑證：先連一次，順便確認網站正常
URL="https://$NAME.$DOMAIN/"
say "確認 ${URL}（第一次會申請憑證，最多等一分鐘）"
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 90 "$URL" || true)"
if [ "$code" = "200" ]; then
  say "完成：$URL"
else
  printf '已部署，但 %s 回應 %s。可以稍後再開開看；DNS 要有 *.%s 指到主機。\n' "$URL" "${code:-（連不上）}" "$DOMAIN" >&2
  exit 1
fi
