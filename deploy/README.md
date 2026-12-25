# Linux systemd 部署

這個目錄提供 **system service**（不是 `systemd --user`）的 unit 與一支自動化部署腳本。它們不會在 macOS 或目前工作站自動安裝、建立帳號、啟動服務，也不會覆寫既有 `.env`、SQLite、X profile 或 session。以下命令請在你的 Debian/Ubuntu/Oracle Linux 主機上，由你確認路徑與秘密後執行。

## 快速路徑：`install.sh`

`deploy/install.sh` 把下面「首次安裝／更新／移除」的步驟自動化，而且可以先用 `--dry-run` 檢視它打算做什麼：

```bash
sudo bash deploy/install.sh install --dry-run   # 只印出計畫，不改動系統
sudo bash deploy/install.sh install             # 建立帳號、目錄、unit，建置並啟動
sudo bash deploy/install.sh update              # 先備份資料目錄，再更新並重啟
sudo bash deploy/install.sh status              # 狀態與日誌（唯讀，不需要 root）
sudo bash deploy/install.sh uninstall --purge-data --yes
```

它的安全設計：

- **`--dry-run` 先看再做**：任何命令都先印出即將執行的動作，不觸碰系統。
- **絕不覆蓋既有環境檔**：只有在 `/etc/wherry/wherry.env` 不存在時才從 `.env.example` 建立，並把 `DATA_DIR` 改寫成絕對路徑（範本裡的 `DATA_DIR=./data` 是相對路徑）。既有檔案只會檢查權限與 `DATA_DIR`，內容不會顯示；唯一會改到的是[換名稱](#rename)時寫死的舊位置。
- **秘密不外洩**：腳本只讀 `DATA_DIR` 這類非秘密鍵做一致性檢查，token／session 一律不印。
- **預設不刪資料**：`uninstall` 預設保留環境檔與資料目錄；要刪除必須明示 `--purge-config`／`--purge-data`，且需要互動確認或 `--yes`。
- **更新前先備份**：`update` 先停止服務，把整個資料目錄（含 SQLite 的 `-wal`／`-shm`）tar 到 `/var/backups/wherry/`，再同步程式碼與重建。
- **避開以 root 跑 npm**：預設會警告 `npm ci` 會以 root 執行套件安裝腳本；可加 `--build-user <非root帳號>` 改用該帳號建置，完成後安裝目錄會鎖成 `root:root` 並移除群組寫入權。`--prune-dev` 可進一步移除 devDependencies。
- **路徑先驗證**：拒絕相對路徑、含空白或換行的路徑，以及位於家目錄底下的資料目錄（unit 有 `ProtectHome=true`，會寫不進去）。

常用選項：`--prefix`、`--data-dir`、`--env-file`、`--service`、`--user`、`--group`、`--build-user`、`--prune-dev`、`--no-start`、`--no-build`。完整清單：`bash deploy/install.sh --help`。

腳本只負責程式與服務的部署；**匯入 X 登入仍是手動步驟**（見下方「X session 安裝」），`install` 結束時會把接下來該做什麼印在最後。以下各節是同樣步驟的手動版本，也是腳本實際執行的內容。

更新時沒有指定的路徑與帳號會沿用安裝時的，不必每次重打。

<a id="rename"></a>
## 從舊名稱更新

這個專案以前叫 `Twitter-Sharkey-Bluesky` 和 `crosspost-bridge`，舊安裝的服務、帳號和目錄也用這些名字。照常執行 `update` 就會一次換好，資料、登入和設定都保留：

| | 以前 | 現在 |
|---|---|---|
| 程式 | `/opt/Twitter-Sharkey-Bluesky` | `/opt/Wherry` |
| 資料 | `/var/lib/crosspost-bridge` | `/var/lib/wherry` |
| 環境檔 | `/etc/crosspost-bridge/crosspost-bridge.env` | `/etc/wherry/wherry.env` |
| 服務 | `crosspost-bridge` | `wherry` |
| 帳號 | `crosspost` | `wherry` |
| 備份 | `/var/backups/crosspost-bridge` | `/var/backups/wherry` |

- 建置失敗、中途按 Ctrl+C 或斷線，都會換回原樣並重新啟動舊服務。中途斷電的話，再執行一次 `update` 會接著做完。
- 自己指定過的位置不會動。新名稱已經被別的東西用掉、資料目錄是掛載點，或帳號還有別的服務在用時，那一項維持舊名稱，並說明原因。
- 環境檔、`wherry.toml` 和 unit 的 drop-in 裡寫死的舊位置會一起改。自己寫的排程、備份或監控要自己改。
- 舊的程式目錄換好後會刪除；裡面有不屬於程式的檔案時會整個留著，並列出是哪些。
- 不想換名稱，就加上 `--service crosspost-bridge`。
- 資料庫檔名仍是 `crosspost.sqlite`。

## 目錄與權限

建議的固定位置。程式碼就放在 `/opt/Wherry` 的話，`install.sh` 會直接在那裡建置，不會另外複製一份。服務在資料目錄裡執行，所以程式目錄裡的 `.env` 和 `wherry.toml` 對它沒有作用。

| 用途 | 位置 | 建議擁有者／權限 |
|---|---|---|
| 程式碼與 `dist/` | `/opt/Wherry` | `root:root`，目錄 0755；服務只讀 |
| SQLite、WAL、媒體、X profile | `/var/lib/wherry` | `wherry:wherry`，根目錄 0700 |
| service 環境與秘密 | `/etc/wherry/wherry.env` | `root:wherry`，檔案 0640；不要進 git |
| systemd unit | `/etc/systemd/system/wherry.service` | `root:root`，檔案 0644 |

正式服務使用獨立、非 root 的 `wherry` 帳號。這同時讓 Chromium 可以保留 sandbox；不要為了省事以 root 跑服務或把 `X_SANDBOX=false` 當成一般修復。

## 首次安裝

先確認主機已安裝 Node.js 24 或更新版本、與 CPU 架構相容的 Chromium，以及 npm。`playwright-core` 不會替你下載瀏覽器。

```bash
sudo useradd --system --create-home --home-dir /var/lib/wherry \
  --shell /usr/sbin/nologin wherry
sudo install -d -o root -g root -m 0755 /opt/Wherry
sudo install -d -o wherry -g wherry -m 0700 /var/lib/wherry
sudo install -d -o root -g wherry -m 0750 /etc/wherry
```

以安全方式把已核對的 source checkout 放到 `/opt/Wherry`，再在建置目錄執行：

```bash
cd /opt/Wherry
sudo npm ci
sudo npm run verify
sudo chown -R root:root /opt/Wherry
```

`npm ci` 會執行套件安裝 lifecycle；只使用你已審核的 lockfile，並在公開或不受信任的 checkout 上先檢查 `package.json`。若希望編譯時不讓服務帳號接觸 source，可在暫存建置目錄完成 `npm ci && npm run build`，再只部署已核對的 `dist/`、`node_modules/`、`package.json`。

建立服務環境檔。不要把現有設定直接覆蓋掉；逐項合併 `.env.example` 的新鍵：

```bash
sudo install -o root -g wherry -m 0640 .env.example \
  /etc/wherry/wherry.env
sudoedit /etc/wherry/wherry.env
```

核對這些跟機器有關的值，其他留著註解就好，之後在 Telegram 機器人裡設定。寫在環境檔裡的項目會固定住，機器人改不了：

```dotenv
DATA_DIR=/var/lib/wherry
HOST=127.0.0.1
PORT=3000
X_PROFILE_DIR=/var/lib/wherry/x-profile
X_SESSION_FILE=/var/lib/wherry/x-session.json
```

Node 的絕對路徑是寫在 unit 的 `ExecStart` 裡（systemd 不會展開程式位置上的變數），由 `deploy/install.sh` 依偵測結果產生，不在這個環境檔設定。

接著接好 Telegram 機器人。如果已經有服務在輪詢同一個機器人，請先用 `sudo systemctl stop wherry.service` 停止服務。設定程式會問 bot token、給你一個連結確認擁有者，再把設定寫進 `/var/lib/wherry/wherry.toml`。最後問要不要啟動服務時選 n，因為服務由 systemd 管理。

```bash
sudo systemd-run --pty --wait --collect --uid=wherry --gid=wherry \
  --property=EnvironmentFile=/etc/wherry/wherry.env \
  --working-directory=/var/lib/wherry /usr/bin/node /opt/Wherry/dist/cli.js setup --telegram
```

服務已安裝的話，執行後用 `sudo systemctl restart wherry.service` 啟動。第一次接好機器人且尚未選平台時，它會傳來設定選單，也可以用 `/settings` 開啟（[說明](../docs/configuration.md#bot-settings)）。不用機器人就把 `--telegram` 拿掉，第一題選 n，改成逐題回答。

以前安裝的環境檔裡有完整設定，機器人的開關會顯示 🔒。想改用機器人設定，就把環境檔裡的平台設定刪掉（先抄下密碼），再執行上面的命令。

自動發到 X 預設關閉，打開前請先讀 [README 的說明](../README.md#x-policy)。

安裝 unit 並啟動。unit 樣板的 `ExecStart` 預設寫 `/usr/bin/node`；先確認你的 node 就在那裡（`command -v node`），若不是，安裝後改掉那一行的執行檔路徑：

```bash
sudo install -o root -g root -m 0644 deploy/wherry.service \
  /etc/systemd/system/wherry.service
# node 不在 /usr/bin/node 時（把 /usr/bin/node 換成 command -v node 的結果）：
# sudo sed -i "s|^ExecStart=/usr/bin/node |ExecStart=$(command -v node) |" \
#   /etc/systemd/system/wherry.service
sudo systemd-analyze verify /etc/systemd/system/wherry.service
sudo systemctl daemon-reload
sudo systemctl enable --now wherry.service
sudo systemctl status --no-pager wherry.service
```

`ExecStart` 的執行檔必須是字面絕對路徑——systemd 不會展開程式位置上的變數（`ExecStart=${NODE_BIN} …` 會導致 `Failed at step EXEC … No such file or directory`）。用 `install.sh` 的話這行會自動填成偵測到的 node 路徑，不必手改。node 也必須裝在系統路徑：unit 有 `ProtectHome=true`，`/home` 底下（例如 nvm）的 node 無法被執行。

本 unit 使用 `Restart=on-failure`、啟動限流與 60 秒的 SIGTERM 停止寬限。程式收到 SIGTERM 後會停止新輪詢、等待目前工作序列與瀏覽器關閉，再釋放資料目錄鎖。

## X session 安裝

最簡單的是在機器人的 `/settings` 打開 X，再照指示把 `x-session.json` 傳給它，不必停服務。登入檔會經過 Telegram 的伺服器；不能接受就用下面的做法。

推薦在有桌面的可信電腦使用 `login`／`export-session`，再以 SSH/SFTP 傳輸到服務使用者可讀的私密位置。伺服器上先停止服務，使用**同一份 environment file**執行 import，完成後刪除暫存檔：

```bash
sudo systemctl stop wherry.service
sudo install -o wherry -g wherry -m 0600 /secure/x-session.json \
  /var/lib/wherry/x-session.json
sudo -u wherry -- /usr/bin/env NODE_ENV=production \
  DATA_DIR=/var/lib/wherry \
  X_HANDLE=你的帳號 X_SESSION_FILE=/var/lib/wherry/x-session.json \
  /usr/bin/node /opt/Wherry/dist/cli.js import-session
sudo rm -f /secure/x-session.json
sudo systemctl start wherry.service
```

上例中的非秘密值請依服務 environment file 填寫；不要把 bot token、app password、session 或完整設定貼在命令列／shell history。較安全的做法是讓一次性命令讀取受保護的 `EnvironmentFile`，或由受信任的 secret manager 注入必要鍵。若不確定，在機器人的 `/settings` 打開 X 時直接上傳，或使用受信任的 secret manager。

## 更新

每次更新都先停止服務並備份完整狀態目錄；不要在服務運作中執行 `npm ci`、migration、`import-session` 或其他共用資料目錄的 CLI：

```bash
sudo systemctl stop wherry.service
sudo tar --xattrs --acls -C /var/lib -czf /secure/wherry-state-$(date +%Y%m%d%H%M%S).tar.gz wherry
cd /opt/Wherry
sudo git fetch --tags
sudo git checkout <已核對的版本>
sudo npm ci
sudo npm run verify
sudo systemd-analyze verify /etc/systemd/system/wherry.service
sudo systemctl daemon-reload
sudo systemctl start wherry.service
sudo systemctl status --no-pager wherry.service
```

不要刪除 `/var/lib/wherry` 來「解決」卡住的工作。SQLite 的 `-wal`／`-shm` 也要一併備份；`unknown` 工作必須人工對帳，不可因更新而自動重送。

## 檢查與故障排除

```bash
sudo -u wherry -- env NODE_ENV=production DATA_DIR=/var/lib/wherry \
  /usr/bin/node /opt/Wherry/dist/cli.js doctor
sudo journalctl -u wherry.service -n 200 --no-pager
sudo journalctl -u wherry.service -f
sudo systemctl restart wherry.service
```

**不要直接用 root 執行 Wherry 自己的命令**（`install.sh` 不受影響）：root 寫的檔案 `wherry` 打不開，服務會起不來。誤用 root 時程式會先停下來，什麼都不寫，並印出可以直接貼上的命令。如果以前已經用 root 跑過，日誌出現 `EACCES` 或 `unable to open database file`，就把檔案還給服務帳號：

```bash
sudo chown -R wherry:wherry /var/lib/wherry
sudo systemctl restart wherry.service
```

若看到 `DATA_DIR is already in use`，表示服務或另一個 CLI 正在使用同一資料目錄；先用 `systemctl status`／`ps` 核對，不要手動刪 `runtime_lock` 或 SQLite。若 Node 不是裝在 unit 裡寫的路徑，重跑 `sudo bash deploy/install.sh update`（會把偵測到的 node 絕對路徑重寫進 `ExecStart`），或手動改 unit 該行後 `daemon-reload`。注意：node 必須裝在系統路徑（如 NodeSource 的 `/usr/bin/node`）；unit 有 `ProtectHome=true`，放在 `/home` 底下的 node（例如 nvm）無法被執行。

systemd unit 使用 `ProtectSystem=strict`，只允許 `/var/lib/wherry` 寫入；不設 `PrivateNetwork`，因為平台 API、Telegram、媒體與 X 讀取都需要出站網路。若主機的 systemd 版本不支援某項沙盒設定，先用 `systemd-analyze verify /etc/systemd/system/wherry.service` 找出確切錯誤，再做最小化 drop-in 調整；不要直接移除所有隔離設定。

## 移除（需你明確決定）

```bash
sudo systemctl disable --now wherry.service
sudo rm /etc/systemd/system/wherry.service
sudo systemctl daemon-reload
```

以上不會刪除 `/var/lib/wherry`、環境檔或程式碼。確認已完成備份及秘密撤銷後，才另外處理帳號、資料與 `/etc/wherry`。
