#!/usr/bin/env bash
#
# Wherry 的 systemd system service 部署腳本
#
# 只在 Linux + systemd 上執行，且需要 root 權限。它不會公開任何東西，也不會把秘密
# 印到畫面上：環境檔只會被寫入／檢查，內容不會被讀出來顯示。
#
#   sudo deploy/install.sh install     # 首次安裝（預設命令）
#   sudo deploy/install.sh update      # 更新程式碼並重啟（會先備份資料目錄）
#   sudo deploy/install.sh status      # 查看服務狀態與近期日誌
#   sudo deploy/install.sh uninstall   # 移除服務（預設保留資料與設定）
#
# 每個命令都支援 --dry-run：只印出即將執行的動作，不改動系統。
# 完整說明見 deploy/README.md。

set -Eeuo pipefail

PROG="$(basename "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

# ── 預設值（可用選項覆寫）────────────────────────────────────────────────────
SOURCE_DIR="$REPO_ROOT"
PREFIX="/opt/Wherry"
DATA_DIR="/var/lib/wherry"
ENV_FILE="/etc/wherry/wherry.env"
SERVICE_NAME="wherry"
SERVICE_USER="wherry"
SERVICE_GROUP=""
BACKUP_DIR="/var/backups/wherry"
BUILD_USER=""
NODE_BIN=""
UNIT_TEMPLATE=""
DRY_RUN=0
ASSUME_YES=0
DO_START=1
DO_BUILD=1
PRUNE_DEV=0
PURGE_CONFIG=0
PURGE_DATA=0
GROUP_GIVEN=0
GIVEN=" "       # 命令列指定了哪些名稱與路徑
COMMAND=""
UNIT_DIR="/etc/systemd/system"

# 這個專案改名成 Wherry 以前的預設值。update 遇到還在用它們的安裝，會換成上面的新名稱。
NEW_PREFIX="$PREFIX" NEW_DATA_DIR="$DATA_DIR" NEW_ENV_FILE="$ENV_FILE" NEW_SERVICE_NAME="$SERVICE_NAME" NEW_USER="$SERVICE_USER"
OLD_PREFIX="/opt/Twitter-Sharkey-Bluesky"
OLD_DATA_DIR="/var/lib/crosspost-bridge"
OLD_ENV_FILE="/etc/crosspost-bridge/crosspost-bridge.env"
OLD_SERVICE_NAME="crosspost-bridge"
OLD_USER="crosspost"
OLD_BACKUP_DIR="/var/backups/crosspost-bridge"
RENAME=0        # 裝在這台上的是不是舊名稱
UNIT_CWD=""     # 已安裝的服務在哪個目錄執行

# ── 輸出工具 ─────────────────────────────────────────────────────────────────
log()  { printf '\033[1;34m▸\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m✘\033[0m %s\n' "$*" >&2; exit 1; }

on_error() {
  local code=$?
  local state="；系統可能停在中途狀態，請看上面的訊息再重跑"
  (( ! ${#UNDO[@]} )) || state=""
  printf '\033[1;31m✘\033[0m 第 %s 行執行失敗（結束碼 %s）%s。\n' "${BASH_LINENO[0]:-?}" "$code" "$state" >&2
}
trap on_error ERR

TMP_FILES=()
UNDO=()         # 換名稱到一半失敗時，倒著執行就能回到原樣
cleanup() {
  local i f
  trap - ERR; trap '' INT TERM HUP
  set +e
  if (( ${#UNDO[@]} )); then
    warn "沒有完成，正在換回原本的名稱和服務……"
    for (( i = ${#UNDO[@]} - 1; i >= 0; i-- )); do eval "${UNDO[i]}" || warn "這一步沒有成功，請手動處理：${UNDO[i]}"; done
    warn "已經換回原樣。解決上面的問題後，再跑一次 update。"
  fi
  for f in ${TMP_FILES[@]+"${TMP_FILES[@]}"}; do rm -f -- "$f"; done
}
trap cleanup EXIT

quote_cmd() { local out="" a; for a in "$@"; do out+="$(printf '%q ' "$a")"; done; printf '%s' "${out% }"; }
dry_note()  { printf '  \033[2m[dry-run]\033[0m %s\n' "$*"; }

# 唯一會實際改變系統的入口；dry-run 時只印出來。
run() {
  if (( DRY_RUN )); then dry_note "$(quote_cmd "$@")"; return 0; fi
  printf '  \033[2m$ %s\033[0m\n' "$(quote_cmd "$@")"
  "$@"
}

undo()  { (( DRY_RUN )) || UNDO+=("$(quote_cmd "$@")"); }
move()  { run mv -T -- "$1" "$2"; undo mv -T -- "$2" "$1"; }
given() { [[ "$GIVEN" == *" $1 "* ]]; }

need_root() {
  (( DRY_RUN )) && return 0
  [[ ${EUID:-$(id -u)} -eq 0 ]] || die "需要 root 權限。請用：sudo $PROG $COMMAND"
}

need_linux() {
  if [[ "$(uname -s)" != "Linux" ]]; then
    if (( DRY_RUN )); then warn "目前不是 Linux（$(uname -s)）；--dry-run 只印出計畫，不會真的部署。"; return 0; fi
    die "這個腳本只能在 Linux 上部署 systemd service（目前是 $(uname -s)）。"
  fi
  command -v systemctl >/dev/null 2>&1 || die "找不到 systemctl；這台主機不是 systemd 系統。"
}

usage() {
  cat <<EOF
$PROG — Wherry 的 systemd system service 部署腳本

用法：
  sudo $PROG [命令] [選項]

命令：
  install      首次安裝（預設）：建立帳號與目錄、安裝程式、產生 unit、啟用並啟動
  update       更新：停止服務、備份資料目錄、同步程式碼、重新建置、重啟
               （還在用舊名稱 crosspost-bridge 的安裝會一併換成 Wherry 的名稱）
  status       顯示服務狀態、unit 內容與近期日誌
  uninstall    停止並移除 unit（預設保留環境檔與資料目錄）

選項（已經裝過的話，沒指定的路徑與帳號沿用安裝時的）：
  --source DIR        程式碼來源目錄（預設：$REPO_ROOT）
  --prefix DIR        程式安裝位置（預設：$PREFIX）
  --data-dir DIR      SQLite／媒體／X profile 的位置（預設：$DATA_DIR）
  --env-file FILE     環境檔位置（預設：$ENV_FILE）
  --service NAME      unit 名稱（預設：$SERVICE_NAME）
  --user NAME         服務執行帳號（預設：$SERVICE_USER）
  --group NAME        服務執行群組（預設：與帳號同名）
  --backup-dir DIR    update 的備份輸出目錄（預設：$BACKUP_DIR）
  --build-user NAME   用這個非 root 帳號跑 npm ci／npm run verify（預設：root，會跳警告）
  --prune-dev         建置後移除 devDependencies（縮小攻擊面；之後不能在該目錄跑測試）
  --no-start          安裝或更新後不要啟動服務
  --no-build          跳過 npm ci／npm run verify（假設 dist/ 已建好）

  --dry-run           只印出即將執行的動作，不改動系統
  -y, --yes           不互動確認（僅影響 uninstall 的破壞性選項）
  --purge-config      uninstall 時一併刪除環境檔
  --purge-data        uninstall 時一併刪除資料目錄（需要 --yes 或互動確認）
  -h, --help          顯示這份說明

範例：
  sudo $PROG install --dry-run                     # 先看它會做什麼
  sudo $PROG install                               # 正式安裝
  sudo $PROG install --build-user builder --prune-dev
  sudo $PROG update                                # 更新並自動備份
  sudo $PROG uninstall --purge-data --yes          # 連資料一起移除

注意：X 發文永遠是手動的，這個腳本不會、也無法代你發文到 X。
      X 登入 session 要在服務安裝後另外匯入（見 deploy/README.md）。
EOF
}

# ── 已經安裝的服務 ───────────────────────────────────────────────────────────
unit_value() { sed -n "s/^$2=//p" "$1" | tail -n 1; }

# 服務實際用的路徑與帳號以它的 unit 為準，命令列指定的優先；更新時就不必重打安裝時的選項。
adopt_installed() {
  local unit pair value
  if ! given SERVICE_NAME && [[ -f "$UNIT_DIR/$OLD_SERVICE_NAME.service" ]]; then
    SERVICE_NAME="$OLD_SERVICE_NAME"; RENAME=1
  fi
  unit="$UNIT_DIR/$SERVICE_NAME.service"
  [[ -f "$unit" ]] || return 0
  UNIT_CWD="$(unit_value "$unit" WorkingDirectory)"
  value="$(unit_value "$unit" ExecStart)"; value="${value#* }"
  if ! given PREFIX && [[ "$value" == /*/dist/cli.js\ serve ]]; then PREFIX="${value%/dist/cli.js serve}"; fi
  if ! given SERVICE_USER && (( ! GROUP_GIVEN )); then SERVICE_GROUP="$(unit_value "$unit" Group)"; fi
  for pair in DATA_DIR=ReadWritePaths ENV_FILE=EnvironmentFile SERVICE_USER=User; do
    value="$(unit_value "$unit" "${pair#*=}")"
    if ! given "${pair%%=*}" && [[ -n "$value" ]]; then printf -v "${pair%%=*}" '%s' "$value"; fi
  done
}

# ── 參數解析 ─────────────────────────────────────────────────────────────────
parse_args() {
  while (($#)); do
    case "$1" in
      install|update|status|uninstall)
        [[ -z "$COMMAND" ]] || die "只能指定一個命令（已有 $COMMAND）"
        COMMAND="$1"; shift ;;
      --source)     SOURCE_DIR="${2:?--source 需要一個路徑}"; shift 2 ;;
      --prefix)     GIVEN+="PREFIX "; PREFIX="${2:?--prefix 需要一個路徑}"; shift 2 ;;
      --data-dir)   GIVEN+="DATA_DIR "; DATA_DIR="${2:?--data-dir 需要一個路徑}"; shift 2 ;;
      --env-file)   GIVEN+="ENV_FILE "; ENV_FILE="${2:?--env-file 需要一個路徑}"; shift 2 ;;
      --service)    GIVEN+="SERVICE_NAME "; SERVICE_NAME="${2:?--service 需要一個名稱}"; shift 2 ;;
      --user)       GIVEN+="SERVICE_USER "; SERVICE_USER="${2:?--user 需要一個名稱}"; shift 2 ;;
      --group)      SERVICE_GROUP="${2:?--group 需要一個名稱}"; GROUP_GIVEN=1; shift 2 ;;
      --backup-dir) GIVEN+="BACKUP_DIR "; BACKUP_DIR="${2:?--backup-dir 需要一個路徑}"; shift 2 ;;
      --build-user) BUILD_USER="${2:?--build-user 需要一個名稱}"; shift 2 ;;
      --prune-dev)  PRUNE_DEV=1; shift ;;
      --no-start)   DO_START=0; shift ;;
      --no-build)   DO_BUILD=0; shift ;;
      --dry-run)    DRY_RUN=1; shift ;;
      -y|--yes)     ASSUME_YES=1; shift ;;
      --purge-config) PURGE_CONFIG=1; shift ;;
      --purge-data)   PURGE_DATA=1; shift ;;
      -h|--help)    usage; exit 0 ;;
      *) die "未知參數：$1（用 --help 看用法）" ;;
    esac
  done
  COMMAND="${COMMAND:-install}"
  adopt_installed
  [[ -n "$SERVICE_GROUP" ]] || SERVICE_GROUP="$SERVICE_USER"

  # 路徑必須是絕對路徑，且不能含有會破壞 unit 樣板的換行或分隔字元。
  local name value
  for name in PREFIX DATA_DIR ENV_FILE SOURCE_DIR BACKUP_DIR; do
    value="${!name}"
    [[ "$value" == /* ]] || die "$name 必須是絕對路徑（目前：$value）"
    case "$value" in
      *$'\n'*|*'|'*) die "$name 不能包含換行或 | 字元（目前：$value）" ;;
      *[[:space:]]*) die "$name 不能包含空白字元；unit 檔無法安全引用這種路徑（目前：$value）" ;;
    esac
  done
  [[ "$SERVICE_NAME" =~ ^[A-Za-z0-9_.@-]+$ ]] || die "--service 只允許英數字與 _ . @ -（目前：$SERVICE_NAME）"
  [[ "$SERVICE_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "--user 不是合法的 Linux 帳號名稱（目前：$SERVICE_USER）"
  [[ "$SERVICE_GROUP" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "--group 不是合法的 Linux 群組名稱（目前：$SERVICE_GROUP）"
  if [[ -n "$BUILD_USER" && ! "$BUILD_USER" =~ ^[a-z_][a-z0-9_-]*$ ]]; then
    die "--build-user 不是合法的 Linux 帳號名稱（目前：$BUILD_USER）"
  fi
}

# ── 前置檢查 ─────────────────────────────────────────────────────────────────
require_node() {
  command -v node >/dev/null 2>&1 || die "找不到 node；請先安裝 Node.js 24 或更新版本。"
  local version major
  version="$(node -p 'process.versions.node' 2>/dev/null)" || die "無法執行 node。"
  major="${version%%.*}"
  (( major >= 24 )) || die "需要 Node.js >= 24，這台主機是 $version。"
  NODE_BIN="$(command -v node)"
}

check_source() {
  [[ -f "$SOURCE_DIR/package.json" ]] || die "在 $SOURCE_DIR 找不到 package.json；用 --source 指定程式碼目錄。"
  UNIT_TEMPLATE="$SOURCE_DIR/deploy/wherry.service"
  [[ -f "$UNIT_TEMPLATE" ]] || die "找不到 unit 樣板 $UNIT_TEMPLATE"
  [[ -f "$SOURCE_DIR/.env.example" ]] || die "找不到 $SOURCE_DIR/.env.example，無法產生環境檔範本。"
  if (( ! DO_BUILD )) && [[ ! -f "$SOURCE_DIR/dist/cli.js" ]]; then
    die "--no-build 需要 $SOURCE_DIR/dist/cli.js 已存在。"
  fi
}

check_data_dir_location() {
  case "$DATA_DIR" in
    /home/*|/root/*|/run/user/*)
      die "資料目錄 $DATA_DIR 位於家目錄底下，但 unit 有 ProtectHome=true，服務會無法寫入。
    請改用 /var/lib/... ，或在 $SERVICE_NAME.service.d/ 放一個 drop-in 設定 ProtectHome=read-only。" ;;
  esac
}

# 只讀非秘密鍵，且不外印環境檔其他內容。
env_file_value() {
  local file="$1" key="$2" line
  [[ -r "$file" ]] || return 1
  line="$(sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=[[:space:]]*//p" "$file" | tail -n 1)"
  [[ -n "$line" ]] || return 1
  line="${line%%$'\r'}"
  line="${line%\"}"; line="${line#\"}"
  line="${line%\'}"; line="${line#\'}"
  printf '%s' "${line%"${line##*[![:space:]]}"}"
}

# ── 帳號與目錄 ───────────────────────────────────────────────────────────────
ensure_account() {
  local nologin="/usr/sbin/nologin"
  [[ -x "$nologin" ]] || nologin="/sbin/nologin"
  [[ -x "$nologin" ]] || nologin="/bin/false"

  if id -u "$SERVICE_USER" >/dev/null 2>&1; then
    ok "服務帳號 $SERVICE_USER 已存在，沿用。"
  else
    run useradd --system --create-home --home-dir "$DATA_DIR" --shell "$nologin" "$SERVICE_USER"
    (( DRY_RUN )) || ok "已建立系統帳號 $SERVICE_USER。"
  fi
  if (( GROUP_GIVEN )) && ! getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
    run groupadd --system "$SERVICE_GROUP"
  fi
}

ensure_dirs() {
  run install -d -o root -g root -m 0755 "$PREFIX"
  run install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0700 "$DATA_DIR"
  run install -d -o root -g "$SERVICE_GROUP" -m 0750 "$(dirname -- "$ENV_FILE")"
}

# ── 程式碼部署與建置 ─────────────────────────────────────────────────────────
sync_source() {
  if [[ "${SOURCE_DIR%/}" == "${PREFIX%/}" ]]; then
    ok "程式碼目錄與安裝目錄相同，跳過程式碼複製。"
    return 0
  fi
  log "同步程式碼：$SOURCE_DIR → $PREFIX"
  local -a excluded=(.git data node_modules .env '.env.*' 'wherry.toml*' x-session.json '*.session.json')
  (( DO_BUILD )) && excluded+=(dist)
  local name rsync_excludes=() tar_excludes=()
  for name in "${excluded[@]}"; do
    rsync_excludes+=("--exclude=$name")
    tar_excludes+=("--exclude=./$name")
  done
  if (( DRY_RUN )); then
    dry_note "rsync -a --delete ${rsync_excludes[*]} $SOURCE_DIR/ $PREFIX/"
    dry_note "install -m 0644 $SOURCE_DIR/.env.example $PREFIX/.env.example"
    return 0
  fi
  if command -v rsync >/dev/null 2>&1; then
    run rsync -a --delete "${rsync_excludes[@]}" "$SOURCE_DIR/" "$PREFIX/"
  else
    # 沒有 rsync 時用 tar 管線。run() 的 stdout 會破壞 tar 資料。
    printf '  \033[2m$ tar 管線複製程式碼\033[0m\n'
    tar -C "$SOURCE_DIR" "${tar_excludes[@]}" -cf - . | tar -C "$PREFIX" -xf -
  fi
  run install -m 0644 "$SOURCE_DIR/.env.example" "$PREFIX/.env.example"
}

build_app() {
  if (( ! DO_BUILD )); then
    warn "--no-build：跳過 npm ci 與 npm run verify。"
    return 0
  fi
  if [[ -n "$BUILD_USER" ]]; then
    log "以 $BUILD_USER 身分建置（避免安裝腳本以 root 執行）"
    run chown -R "$BUILD_USER" "$PREFIX"
  else
    warn "npm ci 會以 root 執行套件安裝腳本；只在你已審核過 lockfile 的 checkout 上這樣做。"
    warn "想避免的話，加 --build-user <非root帳號> 重跑。"
  fi
  log "安裝相依並建置（npm ci → npm run verify）"
  if (( DRY_RUN )); then
    if [[ -n "$BUILD_USER" ]]; then
      dry_note "runuser -u $BUILD_USER -- npm ci --no-audit --no-fund   （在 $PREFIX）"
      dry_note "runuser -u $BUILD_USER -- npm run verify              （在 $PREFIX）"
    else
      dry_note "npm ci --no-audit --no-fund   （在 $PREFIX）"
      dry_note "npm run verify                （在 $PREFIX）"
    fi
    (( PRUNE_DEV )) && dry_note "npm prune --omit=dev          （在 $PREFIX）"
  else
    local npm_prefix=(env "HOME=$PREFIX" "PATH=$PATH")
    if [[ -n "$BUILD_USER" ]]; then
      ( cd "$PREFIX" && runuser -u "$BUILD_USER" -- "${npm_prefix[@]}" npm ci --no-audit --no-fund )
      ( cd "$PREFIX" && runuser -u "$BUILD_USER" -- "${npm_prefix[@]}" npm run verify )
      (( PRUNE_DEV )) && ( cd "$PREFIX" && runuser -u "$BUILD_USER" -- "${npm_prefix[@]}" npm prune --omit=dev )
    else
      ( cd "$PREFIX" && npm ci --no-audit --no-fund )
      ( cd "$PREFIX" && npm run verify )
      (( PRUNE_DEV )) && ( cd "$PREFIX" && npm prune --omit=dev )
    fi
  fi
  run chown -R root:root "$PREFIX"
  run chmod -R go-w "$PREFIX"
  (( DRY_RUN )) || ok "程式已建置並鎖定為 root 唯讀。"
}

# ── 環境檔 ───────────────────────────────────────────────────────────────────
# 設定單一非秘密鍵（只用於剛從範本建立的新檔；既有檔案一律不動）。
set_env_value() {
  local file="$1" key="$2" value="$3" escaped
  if (( DRY_RUN )); then dry_note "把 $file 的 $key 設為 $value"; return 0; fi
  escaped="$(printf '%s' "$value" | sed -e 's/[\\&|]/\\&/g')"
  if grep -qE "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file"; then
    sed -i -E "s|^[[:space:]]*(export[[:space:]]+)?${key}=.*|${key}=${escaped}|" "$file"
  else
    printf '%s=%s\n' "$key" "$value" >> "$file"
  fi
}

ensure_env_file() {
  if [[ -e "$ENV_FILE" ]] || (( RENAME && DRY_RUN )); then
    ok "沿用原本的環境檔：$ENV_FILE"
    run chmod 0640 "$ENV_FILE"
    run chown root:"$SERVICE_GROUP" "$ENV_FILE"

    local configured
    configured="$(env_file_value "$ENV_FILE" DATA_DIR || true)"
    if [[ -n "$configured" && "$configured" != /* ]]; then
      warn "環境檔的 DATA_DIR=$configured 是相對路徑，服務會去錯的地方找資料。"
      warn "請改成絕對路徑（例如 DATA_DIR=$DATA_DIR）。"
    elif [[ -n "$configured" && "${configured%/}" != "${DATA_DIR%/}" ]]; then
      warn "環境檔裡的 DATA_DIR=$configured 與 --data-dir $DATA_DIR 不一致。"
      warn "unit 的 ReadWritePaths 用的是 $DATA_DIR；請改環境檔，或用 --data-dir $configured 重跑。"
    fi
    return 0
  fi

  log "從範本建立環境檔：$ENV_FILE"
  run install -o root -g "$SERVICE_GROUP" -m 0640 "$SOURCE_DIR/.env.example" "$ENV_FILE"
  # 範本裡的 DATA_DIR=./data 是相對路徑，新檔一律改寫成絕對路徑。
  # X_PROFILE_DIR／X_SESSION_FILE 留空即可，它們會跟著 DATA_DIR 解析成絕對路徑。
  set_env_value "$ENV_FILE" DATA_DIR "$DATA_DIR"
  if (( ! DRY_RUN )); then
    local written
    written="$(env_file_value "$ENV_FILE" DATA_DIR || true)"
    [[ "$written" == "${DATA_DIR%/}" || "${written%/}" == "${DATA_DIR%/}" ]] \
      || die "環境檔的 DATA_DIR 沒有正確寫入（目前：${written:-空}）；請手動設定成 $DATA_DIR。"
  fi
  ok "目前是預覽模式，不會對外發布；還沒啟用任何平台，接下來的設定步驟會印在最後。"
}

# ── unit 檔 ──────────────────────────────────────────────────────────────────
sed_escape() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }

render_unit() {
  local out="$1" p d e u g n
  p="$(sed_escape "$PREFIX")"; d="$(sed_escape "$DATA_DIR")"; e="$(sed_escape "$ENV_FILE")"
  u="$(sed_escape "$SERVICE_USER")"; g="$(sed_escape "$SERVICE_GROUP")"; n="$(sed_escape "$NODE_BIN")"
  # ExecStart 的執行檔必須是字面絕對路徑：systemd 不會展開程式位置上的變數。
  sed -e "s|^User=.*|User=$u|" \
      -e "s|^Group=.*|Group=$g|" \
      -e "s|^WorkingDirectory=.*|WorkingDirectory=$d|" \
      -e "s|^ExecStart=.*|ExecStart=$n $p/dist/cli.js serve|" \
      -e "s|^EnvironmentFile=.*|EnvironmentFile=$e|" \
      -e "s|^ReadWritePaths=.*|ReadWritePaths=$d|" \
      "$UNIT_TEMPLATE" > "$out"
}

install_unit() {
  local tmp
  tmp="$(mktemp)"; TMP_FILES+=("$tmp")
  render_unit "$tmp"
  if (( DRY_RUN )); then
    dry_note "寫入 $UNIT_DIR/$SERVICE_NAME.service（由 $UNIT_TEMPLATE 產生）："
    sed 's/^/      /' "$tmp"
    return 0
  fi
  run install -o root -g root -m 0644 "$tmp" "$UNIT_DIR/$SERVICE_NAME.service"
  if command -v systemd-analyze >/dev/null 2>&1; then
    local output status
    output="$(systemd-analyze verify "$UNIT_DIR/$SERVICE_NAME.service" 2>&1)" && status=0 || status=$?
    [[ -n "$output" ]] && printf '%s\n' "$output" | sed 's/^/    /'
    if (( status == 0 )); then ok "unit 語法檢查通過。"
    else warn "systemd-analyze 對 unit 提出警告（常見於舊版 systemd 不認得某些沙盒選項）；請看上面的訊息。"; fi
  fi
}

# ── systemd 操作 ─────────────────────────────────────────────────────────────
daemon_reload() { run systemctl daemon-reload; }

start_service() {
  run systemctl enable "$SERVICE_NAME.service" || return
  if (( ! DO_START )); then
    (( DRY_RUN )) || ok "已設為開機啟動（--no-start：這次不啟動）。"
    return 0
  fi
  run systemctl restart "$SERVICE_NAME.service" || return
  (( DRY_RUN )) && return 0

  local waited=0
  while (( waited < 20 )); do
    systemctl is-active --quiet "$SERVICE_NAME.service" && break
    sleep 1; waited=$((waited + 1))
  done
  if systemctl is-active --quiet "$SERVICE_NAME.service"; then
    ok "服務已啟動：$SERVICE_NAME.service"
    return 0
  fi
  warn "服務沒有在 20 秒內進入 active 狀態；以下是最近的日誌："
  systemctl --no-pager --full status "$SERVICE_NAME.service" 2>&1 | sed 's/^/    /' || true
  journalctl -u "$SERVICE_NAME.service" -n 40 --no-pager 2>&1 | sed 's/^/    /' || true
  warn "常見原因：環境檔還是範本、必填設定缺失、資料目錄權限不對。修好後：systemctl restart $SERVICE_NAME"
  return 1
}

# ── 命令實作 ─────────────────────────────────────────────────────────────────
cmd_install() {
  if [[ ! -f "$UNIT_DIR/$SERVICE_NAME.service" && -e "$PREFIX/.git" && "${SOURCE_DIR%/}" != "${PREFIX%/}" ]]; then
    die "$PREFIX 是另一份 git checkout，安裝會蓋掉它。請到那裡執行 deploy/install.sh，或用 --prefix 指定別的位置。"
  fi

  log "步驟 1/7：建立帳號與目錄"
  ensure_account
  ensure_dirs

  log "步驟 2/7：同步程式碼"
  sync_source

  log "步驟 3/7：安裝相依並建置"
  build_app

  log "步驟 4/7：準備環境檔"
  ensure_env_file

  log "步驟 5/7：產生並安裝 systemd unit"
  install_unit
  daemon_reload

  log "步驟 6/7：啟用並啟動"
  local rc=0
  start_service || rc=1

  log "步驟 7/7：完成"
  print_next_steps
  return "$rc"
}

cmd_update() {
  log "更新 $SERVICE_NAME"
  if (( RENAME )); then plan_rename; fi
  if systemctl is-active --quiet "$SERVICE_NAME.service" 2>/dev/null; then
    log "停止服務（避免與共用資料目錄的 CLI 衝突）"
    if (( RENAME )); then undo systemctl start "$SERVICE_NAME.service"; fi
    run systemctl stop "$SERVICE_NAME.service"
  fi
  backup_data
  if (( RENAME )); then
    [[ -e "$TO_PREFIX" ]] || undo rm -rf -- "$TO_PREFIX"
    PREFIX="$TO_PREFIX"
  fi
  sync_source
  build_app
  if (( RENAME )); then apply_rename; fi
  carry_settings
  ensure_env_file
  if (( RENAME )); then
    undo systemctl daemon-reload
    undo rm -f -- "$UNIT_DIR/$SERVICE_NAME.service"
  fi
  install_unit
  if (( RENAME )); then retire_old_unit; fi
  daemon_reload
  UNDO=()   # 到這裡都換好了；之後只剩啟動
  local rc=0
  start_service || rc=1
  if (( RENAME )); then
    if (( rc == 0 )); then drop_old_prefix; fi
    print_names
  fi
  print_next_steps
  return "$rc"
}

backup_data() {
  local backup="$BACKUP_DIR/${SERVICE_NAME}-$(date +%Y%m%d%H%M%S).tar.gz"
  if [[ ! -d "$DATA_DIR" ]]; then warn "找不到資料目錄 $DATA_DIR，跳過備份。"; return 0; fi
  log "備份資料目錄 → $backup"
  run install -d -o root -g root -m 0700 "$BACKUP_DIR"
  if (( DRY_RUN )); then
    dry_note "tar -C $(dirname -- "$DATA_DIR") --xattrs --acls -czf $backup $(basename -- "$DATA_DIR")"
  else
    # 不能用 run()：命令列輸出會混進 tar 的 stdout。
    tar -C "$(dirname -- "$DATA_DIR")" --xattrs --acls -czf "$backup" "$(basename -- "$DATA_DIR")"
    ok "備份完成：$backup（含 SQLite 的 -wal／-shm）"
  fi
}

# ── 換成 Wherry 的名稱 ───────────────────────────────────────────────────────
# 先決定每一項要不要換：自訂過的保持原樣，換不了的沿用舊名稱並說明原因，不讓更新卡住。
# 上次換到一半就斷電的話，已經搬過去的直接接著用。
plan_rename() {
  TO_PREFIX="$PREFIX" TO_DATA_DIR="$DATA_DIR" TO_ENV_FILE="$ENV_FILE" TO_USER="$SERVICE_USER"
  # 程式會在新位置重新建置，不用搬。如果就是從舊目錄執行的，那是使用者自己的 checkout，不動它。
  if ! given PREFIX && [[ "$PREFIX" == "$OLD_PREFIX" && "${SOURCE_DIR%/}" != "$OLD_PREFIX" ]]; then
    if [[ "${SOURCE_DIR%/}" == "$NEW_PREFIX" || -z "$(ls -A -- "$NEW_PREFIX" 2>/dev/null)" ]]; then TO_PREFIX="$NEW_PREFIX"
    else warn "$NEW_PREFIX 已經有別的東西，程式留在 $PREFIX。"; fi
  fi
  if ! given SERVICE_USER && [[ "$SERVICE_USER" == "$OLD_USER" ]]; then
    if ! id -u "$OLD_USER" >/dev/null 2>&1 && id -u "$NEW_USER" >/dev/null 2>&1; then
      SERVICE_USER="$NEW_USER" TO_USER="$NEW_USER"
      if ! getent group "$SERVICE_GROUP" >/dev/null; then SERVICE_GROUP="$NEW_USER"; fi
    elif getent passwd "$NEW_USER" >/dev/null || getent group "$NEW_USER" >/dev/null; then
      warn "已經有別的 $NEW_USER 帳號或群組，服務帳號維持 $OLD_USER。"
    elif grep -lsx "User=$OLD_USER" "$UNIT_DIR"/*.service | grep -qvxF "$UNIT_DIR/$OLD_SERVICE_NAME.service"; then
      warn "還有別的服務使用 $OLD_USER 帳號，所以不改名。"
    else TO_USER="$NEW_USER"; fi
  fi
  if ! given DATA_DIR && [[ "$DATA_DIR" == "$OLD_DATA_DIR" ]] && movable "$DATA_DIR" "$NEW_DATA_DIR"; then
    TO_DATA_DIR="$NEW_DATA_DIR"
    [[ -e "$DATA_DIR" ]] || DATA_DIR="$NEW_DATA_DIR"
  fi
  if ! given ENV_FILE && [[ "$ENV_FILE" == "$OLD_ENV_FILE" ]] && movable "${OLD_ENV_FILE%/*}" "${NEW_ENV_FILE%/*}"; then TO_ENV_FILE="$NEW_ENV_FILE"; fi
  if ! given BACKUP_DIR && [[ -e "$OLD_BACKUP_DIR" ]] && movable "$OLD_BACKUP_DIR" "$BACKUP_DIR"; then move "$OLD_BACKUP_DIR" "$BACKUP_DIR"; fi
}

movable() {
  if [[ -e "$1" && -e "$2" ]]; then warn "$2 已經存在，$1 留在原位。"; return 1; fi
  if mountpoint -q -- "$1" 2>/dev/null; then warn "$1 是掛載點，留在原位。"; return 1; fi
}

apply_rename() {
  log "換成 Wherry 的名稱"
  # systemd 給服務的 HOME 來自帳號資料，所以帳號要跟資料目錄一起換。UID 不變，檔案的擁有者不用改。
  local -a change=() back=()
  if [[ "$TO_DATA_DIR" != "$DATA_DIR" && "$(getent passwd "$SERVICE_USER" | cut -d: -f6)" == "$DATA_DIR" ]]; then
    change+=(-d "$TO_DATA_DIR"); back+=(-d "$DATA_DIR")
  fi
  if [[ "$TO_USER" != "$SERVICE_USER" ]]; then change+=(-l "$TO_USER"); back+=(-l "$SERVICE_USER"); fi
  if (( ${#change[@]} )); then
    if run usermod "${change[@]}" "$SERVICE_USER"; then
      undo usermod "${back[@]}" "$TO_USER"
      if [[ "$TO_USER" != "$SERVICE_USER" && "$SERVICE_GROUP" == "$SERVICE_USER" ]] && run groupmod -n "$TO_USER" "$SERVICE_GROUP"; then
        undo groupmod -n "$SERVICE_GROUP" "$TO_USER"
        SERVICE_GROUP="$TO_USER"
      fi
      SERVICE_USER="$TO_USER"
    else
      warn "帳號 $SERVICE_USER 改不了，帳號和資料目錄都維持原樣。"
      TO_DATA_DIR="$DATA_DIR"
    fi
  fi
  if [[ "$TO_DATA_DIR" != "$DATA_DIR" ]]; then
    move "$DATA_DIR" "$TO_DATA_DIR"
    DATA_DIR="$TO_DATA_DIR"
  fi
  if [[ "$TO_ENV_FILE" != "$ENV_FILE" ]]; then
    [[ ! -e "${ENV_FILE%/*}" ]] || move "${ENV_FILE%/*}" "${TO_ENV_FILE%/*}"
    if (( DRY_RUN )) || [[ -e "${TO_ENV_FILE%/*}/${ENV_FILE##*/}" ]]; then move "${TO_ENV_FILE%/*}/${ENV_FILE##*/}" "$TO_ENV_FILE"; fi
    ENV_FILE="$TO_ENV_FILE"
  fi
  SERVICE_NAME="$NEW_SERVICE_NAME"
}

# 服務以前在程式目錄裡執行，那裡的 .env 和 wherry.toml 也算設定；現在改在資料目錄執行，所以帶過去。
carry_settings() {
  local name
  if [[ -n "$UNIT_CWD" && "$UNIT_CWD" != "$DATA_DIR" ]]; then
    for name in .env wherry.toml; do
      [[ -f "$UNIT_CWD/$name" ]] || continue
      if ! runuser -u "$SERVICE_USER" -- test -r "$UNIT_CWD/$name" 2>/dev/null; then
        warn "服務讀不到 $UNIT_CWD/$name，所以不帶過去。"; continue
      fi
      [[ ! -e "$DATA_DIR/$name" ]] || move "$DATA_DIR/$name" "$DATA_DIR/$name.unused"
      if (( RENAME )); then undo rm -f -- "$DATA_DIR/$name"; fi
      run install -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0600 "$UNIT_CWD/$name" "$DATA_DIR/$name"
    done
  fi
  if (( RENAME )); then repoint "$ENV_FILE" "$DATA_DIR/wherry.toml" "$DATA_DIR/.env"; fi
}

# 檔案裡寫死的舊位置跟著換成新的。
repoint() {
  local file; local -a changes=() as=()
  if [[ "$DATA_DIR" == "$NEW_DATA_DIR" ]]; then changes+=(-e "s#$OLD_DATA_DIR([^[:alnum:]_.-]|\$)#$NEW_DATA_DIR\\1#g"); fi
  if [[ "$ENV_FILE" == "$NEW_ENV_FILE" ]]; then changes+=(-e "s#$OLD_ENV_FILE#$NEW_ENV_FILE#g" -e "s#${OLD_ENV_FILE%/*}/#${NEW_ENV_FILE%/*}/#g"); fi
  (( ${#changes[@]} )) || return 0
  if (( DRY_RUN )); then dry_note "把設定裡寫死的舊位置換成新的：$*"; return 0; fi
  for file in "$@"; do
    TMP_FILES+=("$file.before-rename")
    [[ -f "$file" ]] && grep -qE "$OLD_DATA_DIR|${OLD_ENV_FILE%/*}" "$file" || continue
    # 服務自己的目錄用服務的身分改，root 才不會被那裡的連結帶去改別的檔案。
    if [[ "$file" == "$DATA_DIR"/* ]]; then as=(runuser -u "$SERVICE_USER" --); else as=(env); fi
    "${as[@]}" cp -p -- "$file" "$file.before-rename"
    undo mv -fT -- "$file.before-rename" "$file"
    printf '  \033[2m$ 換掉裡面寫死的舊位置：%s\033[0m\n' "$file"
    "${as[@]}" sed -i -E "${changes[@]}" "$file"
  done
}

# 停用舊 unit；使用者自己加的 drop-in 跟著換名。
retire_old_unit() {
  local old="$UNIT_DIR/$OLD_SERVICE_NAME.service" new="$UNIT_DIR/$SERVICE_NAME.service"
  if [[ -d "$old.d" && ! -e "$new.d" ]]; then
    move "$old.d" "$new.d"
    repoint "$new.d"/*.conf
  fi
  if systemctl is-enabled --quiet "$OLD_SERVICE_NAME.service" 2>/dev/null; then
    undo systemctl enable "$OLD_SERVICE_NAME.service"
    run systemctl disable "$OLD_SERVICE_NAME.service"
  fi
  move "$old" "$old.before-rename"
  TMP_FILES+=("$old.before-rename")
}

# 舊的程式目錄只是一份複製品，換好就刪掉；裡面若有不屬於程式的東西，就整個留著。
drop_old_prefix() {
  [[ "$PREFIX" != "$OLD_PREFIX" && "${SOURCE_DIR%/}" != "$OLD_PREFIX" && -d "$OLD_PREFIX" ]] || return 0
  local path name extra=""
  while IFS= read -r -d '' path; do
    name="${path##*/}"
    case "$name" in
      node_modules|dist|.env.example) continue ;;
      .git|data|.env*|wherry.toml*|x-session.json|*.session.json) ;;
      *) [[ ! -e "$PREFIX/$name" ]] || continue ;;
    esac
    cmp -s -- "$path" "$DATA_DIR/$name" || extra+=" $name"
  done < <(find "$OLD_PREFIX" -mindepth 1 -maxdepth 1 -print0)
  if [[ -z "$extra" ]] && grep -qsF "$OLD_PREFIX" "$ENV_FILE" "$DATA_DIR/wherry.toml" "$DATA_DIR/.env" "$UNIT_DIR/$SERVICE_NAME.service.d"/*.conf; then
    extra=" （設定裡還有項目指向這裡）"
  fi
  if [[ -n "$extra" ]]; then
    warn "服務不再使用 $OLD_PREFIX，但裡面有不是程式的東西，所以沒有刪除：$extra"
    return 0
  fi
  run rm -rf -- "$OLD_PREFIX"
}

print_names() {
  cat <<EOF

名稱已經換成 Wherry，以後用這些：
  服務    $SERVICE_NAME
  帳號    $SERVICE_USER
  程式    $PREFIX
  資料    $DATA_DIR
  環境檔  $ENV_FILE
  備份    $BACKUP_DIR
自己寫的排程、備份或監控若用到舊名稱（$OLD_SERVICE_NAME），記得一起改。
EOF
}

cmd_status() {
  local unit="$UNIT_DIR/$SERVICE_NAME.service"
  printf '\n\033[1m%s.service\033[0m\n' "$SERVICE_NAME"
  if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files "$SERVICE_NAME.service" >/dev/null 2>&1; then
    systemctl --no-pager --full status "$SERVICE_NAME.service" 2>&1 | sed 's/^/  /' || true
  fi
  [[ -f "$unit" ]] || warn "找不到 $unit（服務可能尚未安裝）。"
  printf '\n\033[1m近期日誌\033[0m\n'
  journalctl -u "$SERVICE_NAME.service" -n 40 --no-pager 2>&1 | sed 's/^/  /' || true
  printf '\n\033[1m提示\033[0m\n'
  echo "  · once、import-session 等命令要獨占資料目錄。資料庫版本相符時可以直接用 doctor、status。"
  echo "    需要時先 systemctl stop $SERVICE_NAME，或改用 Telegram 指令（/status、/session）。"
  echo "  · 環境檔：$ENV_FILE（這個腳本不會顯示它的內容）"
  echo "  · 追蹤日誌：journalctl -u $SERVICE_NAME -f"
}

confirm_purge() {
  local what=""
  (( PURGE_DATA )) && what+="資料目錄 $DATA_DIR "
  (( PURGE_CONFIG )) && what+="環境檔 $ENV_FILE"
  printf '\033[1;31m即將刪除%s。\033[0m 這是不可逆的動作，請輸入 yes 確認：' "$what"
  local answer
  read -r answer < /dev/tty || return 1
  [[ "$answer" == "yes" ]]
}

# --purge-data 會 rm -rf 整個目錄，所以先拒絕把系統目錄當成資料目錄的誤用。
check_purge_target() {
  (( PURGE_DATA )) || return 0
  case "$DATA_DIR" in
    /|/bin|/boot|/dev|/etc|/home|/lib|/lib64|/opt|/proc|/root|/sbin|/srv|/sys|/tmp|/usr|/var)
      die "拒絕 --purge-data：$DATA_DIR 是系統目錄，不可能是這個服務的資料目錄。" ;;
    /usr/*|/etc/*|/bin/*|/sbin/*|/boot/*|/dev/*|/proc/*|/sys/*|/lib/*)
      die "拒絕 --purge-data：$DATA_DIR 位於系統目錄底下。" ;;
  esac
  [[ "$DATA_DIR" == */*/* ]] || die "拒絕 --purge-data：$DATA_DIR 看起來不像專用的資料目錄。"
}

cmd_uninstall() {
  log "移除 $SERVICE_NAME（資料與設定預設保留）"
  check_purge_target
  if (( PURGE_DATA || PURGE_CONFIG )); then
    if (( ASSUME_YES )); then
      warn "依 --yes 直接執行破壞性刪除。"
    elif [[ -e /dev/tty ]]; then
      confirm_purge || die "已取消，未刪除任何資料。"
    else
      die "沒有互動終端可確認；要真的刪除請加 --yes。"
    fi
  fi

  if systemctl is-enabled --quiet "$SERVICE_NAME.service" 2>/dev/null \
     || [[ -f "$UNIT_DIR/$SERVICE_NAME.service" ]]; then
    run systemctl disable --now "$SERVICE_NAME.service" || true
  else
    warn "找不到已安裝的 $SERVICE_NAME.service，仍會清理殘留檔案。"
  fi
  run rm -f "$UNIT_DIR/$SERVICE_NAME.service"
  daemon_reload

  if (( PURGE_CONFIG )); then
    run rm -f "$ENV_FILE"
    run rmdir --ignore-fail-on-non-empty -- "$(dirname -- "$ENV_FILE")" || true
    ok "已刪除環境檔（內含秘密，建議一併撤銷那些 token）。"
  else
    ok "保留環境檔：$ENV_FILE"
  fi
  if (( PURGE_DATA )); then
    run rm -rf -- "$DATA_DIR"
    ok "已刪除資料目錄：$DATA_DIR"
  else
    ok "保留資料目錄：$DATA_DIR（含 SQLite、媒體、X profile）"
  fi
  echo
  echo "服務已移除。程式目錄 $PREFIX 與帳號 $SERVICE_USER 仍保留；"
  echo "確定不再需要時再自行處理（該目錄唯讀、不含秘密）。"
}

print_next_steps() {
  cat <<EOF

接下來（由你手動完成，腳本不會代做）
  1. 已設定的機器人不必重配。首次配對或更換擁有者時，最後問要不要啟動時選 n，因為服務由 systemd 管理。
     如果同一個機器人已經在輪詢，先執行 sudo systemctl stop $SERVICE_NAME.service
     sudo systemd-run --pty --wait --collect --uid=$SERVICE_USER --gid=$SERVICE_GROUP \\
       --property=EnvironmentFile=$ENV_FILE \\
       --working-directory=$DATA_DIR $NODE_BIN $PREFIX/dist/cli.js setup --telegram
     sudo systemctl restart $SERVICE_NAME.service
     啟動後可用 /settings 開啟設定選單，平台、密碼、預覽或正式發布都在那裡按。
     寫在 $ENV_FILE 裡的設定會固定住，機器人改不了；要改用機器人設定就刪掉那幾行。
     不用機器人就把 --telegram 拿掉，第一題選 n 逐題回答，或自己編輯環境檔。
  2. 要用 X：在機器人裡打開 X，照指示把 x-session.json 傳給它，不必停機。
     不想讓登入檔經過 Telegram 的話，自己匯入（服務執行中會鎖住資料目錄，先停再匯入）：
     sudo systemctl stop $SERVICE_NAME.service
     sudo -u $SERVICE_USER -- env DATA_DIR=$DATA_DIR X_HANDLE=你的帳號 \\
       X_SESSION_FILE=$DATA_DIR/x-session.json $NODE_BIN $PREFIX/dist/cli.js import-session
     sudo systemctl start $SERVICE_NAME.service
  3. 看狀態：$PROG status      追日誌：journalctl -u $SERVICE_NAME -f

提醒：自動發文到 X 預設關閉。X 禁止這種自動操作，帳號可能被停用，打開前請先讀 README。
EOF
}

# ── 進入點 ───────────────────────────────────────────────────────────────────
main() {
  parse_args "$@"
  if (( DRY_RUN )); then
    printf '\n\033[1mWherry 部署：%s\033[0m（dry-run：不會改動系統）\n\n' "$COMMAND"
  else
    printf '\n\033[1mWherry 部署：%s\033[0m\n\n' "$COMMAND"
  fi

  # status 是唯讀的，不需要 root。
  if [[ "$COMMAND" == "status" ]]; then cmd_status; return 0; fi

  need_linux
  need_root
  if [[ "$COMMAND" == "uninstall" ]]; then cmd_uninstall; return 0; fi

  if (( RENAME )) && [[ "$COMMAND" == "install" ]]; then
    log "這台已經裝過了（$SERVICE_NAME），改成更新。"
    COMMAND="update"
  fi

  require_node
  check_source
  check_data_dir_location

  case "$COMMAND" in
    install) cmd_install ;;
    update)  cmd_update ;;
    *) die "未預期的命令：$COMMAND" ;;
  esac
}

main "$@"
