<p align="center"><img src="docs/avatar.svg" width="128" alt="Wherry"></p>

# Wherry

個人跨平台同步工具：在 X、Bluesky、dvd.chat（Sharkey）、Telegram 頻道或 WordPress Argon 主題的說說發一則，其他平台就各出現一份。哪些平台當來源（`SOURCES`）、發到哪些平台（`DESTINATIONS`）由你決定；預設只從 X 同步出去，**不會自動發到 X**。

- 設定與維運：[`docs/configuration.md`](docs/configuration.md)
- systemd 部署：[`deploy/README.md`](deploy/README.md)
- 設計依據：[`crosspost-decisions.md`](crosspost-decisions.md)（v1.2）、平台限制查核 [`crosspost-spec-review.md`](crosspost-spec-review.md)

**目錄**：[會做與不會做](#scope) · [互相同步](#any-to-any) · [X 政策風險](#x-policy) · [快速開始](#quickstart) · [設定重點](#config) · [指令](#commands) · [同步規則](#rules) · [資料與狀態](#state) · [媒體與網路](#media) · [部署](#deploy) · [已知限制](#limits) · [開發](#dev)

---

<a id="scope"></a>
## 會做與不會做

**會做**

- 讀取來源平台上你自己的新貼文（含幾乎同時發出的自串文），過濾後同步到其他平台；發到 Argon 時一整串合併成一則說說（[互相同步](#any-to-any)）。
- 選用：用你登入的瀏覽器自動發到 X。預設關閉，開啟前請讀[風險](#x-policy)。
- 附上原文連結（發到 X 的除外）：Bluesky 在串文最後多回覆一則 `fixupx.com` 連結；Sharkey 在各則內文底部附可設定的 `X 原文` 連結；Telegram 每則底部附 `X 原文` 連結，不顯示它的預覽卡片（貼文自己有連結時照常預覽那個連結；引用推文時見[下面](#quotes)）；Argon 說說底部附可設定的 `X 原文` 連結。
- 轉換 @提及：貼文裡真的 tag 到的 X 帳號，有映射就換成該平台的原生 ID，沒映射就換成 X 個人頁連結（[細節](#mentions)）。
- 沒開自動發到 X 時，你在其他平台發的貼文會用 Telegram 私聊送**互動提醒**，附一鍵開啟、已填好文字的 X 發文視窗，請你決定要不要手動搬到 X（[細節](#telegram)）。
- 認出你手動貼到別的平台的同一則內容，**不再**回同步到其他平台（[防回音](#echo)）。
- 你刪掉已同步的原文時，自動刪掉它在各平台的副本，Argon 說說則移到垃圾桶；原文在 Telegram 的除外（[細節](#deletes)）。
- 系統錯誤自動轉發到 Telegram 私聊，秘密先遮蔽。
- CLI、網頁介面，以及排程發布（發到 `DESTINATIONS` 裡你勾選的平台）。
- 新加一個平台後，可以挑選之前已同步過的推文**手動補發**過去（[細節](#backfill)）；不會自動把整段歷史灌進新平台。

**不會做**

- ❌ 自動登入 X。沒開 `X_PUBLISH` 時，瀏覽器裡任何會寫入 X 的請求都會被擋下。
- ❌ 反偵測、輪換代理、繞過驗證或速率限制。
- ❌ 同步回覆他人、晚發的自回覆、轉貼或非公開內容（受保護帳號的貼文也算非公開）。
- ❌ 純音訊、動態圖片檔（APNG 等）、X Premium 長文：一律**保留**並通知原因。長文可由通知手動放行（發布時自動分段），其餘沒有發布路徑。

投票不在上面兩類：Sharkey／Telegram 各建一份**獨立**原生投票（票數不與 X 或彼此合併，沿用 X 的截止時間）；Bluesky 與 Argon 說說沒有原生投票，改以文字列出選項並附 X 原投票連結。資料不完整、已過期或敏感的投票仍會保留。

---

<a id="any-to-any"></a>
## 互相同步

```env
SOURCES=x,bluesky,sharkey,telegram,argon
DESTINATIONS=bluesky,sharkey,telegram,argon
```

列在 `SOURCES` 的平台上，你自己的新貼文會同步到 `DESTINATIONS` 裡**除了原平台以外**的每個平台。程式發出去的副本不會再被當成新貼文。`SOURCES` 不設就是只有 `x`，和以前一樣。

| 來源 | 讀取方式 | 刪原文會刪副本 | 編輯會更新副本 |
|---|---|---|---|
| X | 已登入的瀏覽器 | ✓ | ✓ |
| Bluesky、dvd.chat | 官方 API | ✓ | 只有還沒發出前 |
| Argon 說說 | WordPress REST API | ✓ | 只有還沒發出前 |
| Telegram 頻道 | bot 收到的頻道貼文 | ✗（Telegram 不通知 bot） | ✗ |

- **第一次開啟來源**：開啟前就有的貼文只記錄、不同步。
- **Telegram 頻道**：需要 `live`、`TELEGRAM_POLL_COMMANDS=true`，而且 bot 是頻道管理員。只收得到開啟之後的貼文；超過 20 MB 的檔案 bot 拿不到，會保留並通知你。
- **不同步**：回覆別人、轉貼、非公開、X 以外的投票，規則和 X 相同。
- **@提及**：別的平台上同名的可能是另一個人，所以只有 `/map` 對應過的人才會 tag，其他寫成不會 tag 到人的形式。
- **同一則你自己手動貼了兩個平台**：認得出來就視為同一則，只補其他平台；不確定的會先問你。
- **保險**：設了兩個以上的來源時，一小時最多自動同步 30 批，超過的延後，避免設定錯誤時洗版。

---

<a id="x-policy"></a>
## ⚠️ 啟用 X 前請先讀這段

X 官方 Automation Rules 明文禁止 `scripting the X website`，並寫明**可能導致帳號被永久停權**。**讀取也包含在內**，不只是發文。

讀取只看你自己的個人頁、不做任何互動、低頻輪詢，但仍屬該條款描述的技術。風險由你承擔，請自行判斷是否在有價值的帳號上啟用。不啟用（`X_ENABLED=false`）時其他功能照常運作。

### 自動發到 X（`X_PUBLISH`）

**比只讀更容易被發現，也更可能讓帳號被限制或停用。** 官方允許的自動發文方式是付費 API，這裡沒有使用。預設關閉；要開必須同時設 `X_ENABLED=true`、`X_PUBLISH=true`，並把 `x` 加進 `DESTINATIONS`。

- 程式打開 X 的發文頁、填好內容、按下發文。送出前會核對登入的帳號，並檢查請求裡的文字、檔案數和回覆對象；不符就擋下，不會送出。其他會寫入的請求一律擋掉。
- 一天最多 `X_PUBLISH_DAILY_LIMIT` 則（預設 20），超過的延後。
- X 一旦以「像自動化」、帳號鎖定、超過上限等理由拒絕，就停發一天並通知你。
- 送出後讀不到 X 的回應時會標成「結果不明」，不自動重發，請先到 X 確認。
- 長文會依 X 的算法（中文字算 2、網址算 23，上限 280）拆成串文，每則最多 4 個附件。
- 限制：不帶原文連結；圖片的替代文字不會帶過去；敏感的圖片影片不會自動發；在 X 以外編輯不會更新 X 上的副本。

**驗證程度**：2026-12-23 用真的帳號發過一則純文字貼文並刪除，都成功；回覆與單張圖片只跑到送出前一刻，請求攔下核對過、沒有送出。影片與多張圖片還沒有對真站驗證過；X 隨時可能改版，改版後最可能的結果是發不出去並通知你。

影片的 MP4 網址、引用的原文與貼文版本，都取自已登入頁面本來就會收到的 GraphQL 回應（X 播放器本身只給 `blob:` 的 HLS）。時間軸的資料裡沒有時，會用同一個登入狀態另開該則貼文頁讀一次；刪除同步也會定期開啟貼文頁確認原文還在。這些都是唯讀的頁面載入，但仍是對 X 的自動化存取，請一併納入判斷。

同一個端點也用來確認已同步的推文是否被你刪除（[細節](#deletes)）：新推文查得勤、舊推文越查越少，每輪最多 5 則，只查 30 天內的。

---

<a id="quickstart"></a>
## 快速開始

需要 Node.js 24 以上。

```bash
npm install
npm run verify            # 型別檢查 + 測試 + 建置
npm run cli -- setup      # 逐題問你要用哪些平台，產生 wherry.toml
npm run cli -- doctor     # 檢查設定與實際偵測到的瀏覽器
npm run cli -- login      # 啟用 X 時才需要，開瀏覽器手動登入一次
npm run cli -- serve      # 啟動排程、worker 與網頁介面
```

**啟用 X 時才需要 `login`**：X 讀取靠一個持久化瀏覽器 profile。`login` 用你選的瀏覽器開可見視窗，你手動登入（含兩步驟驗證）後回終端機按 Enter，session 就存進 `X_PROFILE_DIR`，之後 `scan`／`serve` 都以無頭模式重用。沒登入的話會撞到登入牆、讀不到任何推文（`scan` 會回報 session 未登入）。

**先用 preview 確認行為**：預設 `APP_MODE=preview` 時，讀取、分類、組批次照常執行（讀 X 是唯讀的），只有「發布」換成 stub 不對外送出。在網頁按「立刻檢查」就能看到偵測到哪些推文、預計發什麼。確認無誤再改 `live`。**改 `live` 時請換一個新的 `DATA_DIR`**：preview 的工作已記為 `succeeded`，沿用同一個資料目錄不會把它們補發到真實平台。

- Telegram 的對外發文、互動提醒、錯誤轉發**只在 `live` 送出**。指令與 session 上傳另需 `TELEGRAM_POLL_COMMANDS=true`。
- 網頁介面預設只綁 `127.0.0.1:3000`。沒設 `WEB_TOKEN` 時只接受 `Host` 為 `127.0.0.1`／`localhost`／`[::1]` 的請求（擋 DNS rebinding）。綁其他位址時 `WEB_TOKEN` 必須至少 32 字元；設了 token 後，**所有 `/api/*`（讀取也算）**都要帶 `Authorization: Bearer <token>`，只有頁面本身與 `/healthz` 不需要。遠端存取請用 SSH 通道：`ssh -L 3000:127.0.0.1:3000 user@host`。

---

<a id="config"></a>
## 設定重點

`npm run cli -- setup` 會逐題問你，並寫進 `wherry.toml`：

- 已經有 `.env` 時，先把裡面的設定自動搬過去，原檔備份為 `.env.bak`。
- 只問還沒決定過的設定，所以更新程式後再跑一次，就只會看到新增的。`setup --all` 會全部重問，並以現在的值當預設。
- 在終端機執行 `serve` 時，如果有還沒決定的設定，或 `.env` 還沒搬，會先問你要不要設定；選 n 就照原樣啟動。背景服務不會停下來問，只在日誌提醒。

自己寫也可以。設定寫在 `wherry.toml`、`.env` 或環境變數都行，同一個設定以環境變數優先，其次是 `.env`。下表用環境變數的名稱；在 `wherry.toml` 裡，`X_HANDLE` 就是 `[x]` 底下的 `handle`，`POLL_SECONDS` 就是最上層的 `poll_seconds`（[規則](docs/configuration.md#loading)）。

| 變數 | 說明 |
|---|---|
| `APP_MODE` | `preview` 用 stub publisher；`live` 才真的發布 |
| `SOURCES` | 從哪些平台同步出去，預設 `x`；可填 `x,bluesky,sharkey,telegram,argon`（[互相同步](#any-to-any)） |
| `DESTINATIONS` | 要同步過去的平台，例如 `bluesky,sharkey,telegram` |
| `X_ENABLED` / `X_HANDLE` | 啟用 X 讀取 |
| `X_PUBLISH` / `X_PUBLISH_DAILY_LIMIT` | 允許自動發到 X，以及一天的上限；預設關閉，[有停權風險](#x-policy) |
| `X_BROWSER` | `auto`（依序找系統 Chrome → Edge → Chromium）、`chrome`、`msedge`、`chromium`、`path`（用 `CHROMIUM_PATH`） |
| `X_PROFILE_DIR` | 登入後保留的瀏覽器 profile 目錄（視同密碼，請保持私密） |
| `BLUESKY_*` | 官方 API，請用 **app password**，不要用主密碼 |
| `BLUESKY_SENSITIVE_LABEL` | 未分類敏感內容的 self-label，預設 `graphic-media`（血腥／暴力，不是通用警告）；可選 `porn`、`sexual`、`nudity` |
| `SHARKEY_*` | API token 權限：發文 `write:notes`、上傳 `write:drive`；指定預設 Drive 資料夾另需 `read:drive` |
| `TELEGRAM_ENABLED` / `TELEGRAM_BOT_TOKEN` | 啟用 bot（token 由 BotFather 取得） |
| `TELEGRAM_PUBLIC_CHAT_ID` | 對外同步的頻道，一律用數字 ID，不是 @username |
| `TELEGRAM_PRIVATE_CHAT_ID` | 你的私聊：互動提醒、錯誤告警、指令回覆、session 上傳 |
| `TELEGRAM_OWNER_ID` | 唯一能下指令、按提醒按鈕、上傳 session 的使用者 |
| `TELEGRAM_POLL_COMMANDS` | `true` 才處理指令與按鈕（僅 `live`） |
| `ARGON_*` | WordPress Argon 說說：網址、帳號與**應用程式密碼**；網站須先讓說說開放 REST API（[步驟](docs/configuration.md#argon)） |

完整設定（用途與取得方式）見 [`docs/configuration.md`](docs/configuration.md)。

**設定會強制檢查**：`DESTINATIONS` 含 `bluesky` 就必須 `BLUESKY_ENABLED=true`，`sharkey` 同理。工具必須觀察那個帳號才能辨認「手動鏡像」，否則防回音失去依據。這是刻意的設計，不能繞過。

---

<a id="commands"></a>
## 指令

### CLI

```bash
npm run cli -- setup                     # 把 .env 搬進 wherry.toml，並詢問還沒決定的設定；--all 全部重問
npm run cli -- serve                     # 常駐：輪詢、worker、網頁介面
npm run cli -- once                      # 跑一輪：收集 → 收斂串文 → 發布
npm run cli -- scan                      # 只收集，不發布
npm run cli -- status                    # 列出 jobs、batches、近期事件
npm run cli -- publish <batchId>         # 對已封存的批次補發布
npm run cli -- schedule <ISO時間> <文字>   # 排程發布（不會排程 X 寫入）
npm run cli -- action <動作> <id>         # 見下表
npm run cli -- backfill                  # 列出已同步、但還沒發到某些平台的推文
npm run cli -- backfill <batchId> [平台,…] # 把這則補發到缺的平台（不寫平台＝全部缺的）
npm run cli -- doctor                    # 檢查設定、瀏覽器、FFmpeg 與 X 登入狀態
npm run cli -- login                     # 本機開瀏覽器登入 X
npm run cli -- export-session            # 匯出 X 登入到 X_SESSION_FILE
npm run cli -- import-session            # 安裝 X_SESSION_FILE 的登入
```

`setup`、`status` 與 `doctor` 在服務執行中也能用（改完設定要重新啟動服務）。資料庫需要升級時，請先停止服務再執行 `status` 或 `doctor`。其他命令需要獨占資料目錄，請先停止服務。

`action` 的動作與 Telegram 指令對應同一套操作：

| 動作 | Telegram | 作用 |
|---|---|---|
| `approve <batchId>` | `/approve` | 放行被保留的批次 |
| `skip <batchId>` | `/skip` | 不同步這個批次 |
| `mirror <id>` | `/mirror <id> [X_URL]` | 標記為手動鏡像；Telegram 可附上你發的 X 連結作為防回音依據 |
| `retry <jobId>` | `/retry`、`/resync` | 重試**明確失敗**（`failed`）的工作 |
| `reconcile <jobId>` | `/reconcile` | 重送結果不明（`unknown`）的工作——**先自己確認遠端沒有發出** |
| `cancel <jobId>` | `/cancel` | 放棄發不出去的工作（例如投票已過期），不再發送或重試 |
| `deleted <jobId>` | `/deleted` | 確認已手動刪除失敗工作的所有 Telegram 訊息，結束工作 |
| `retract <batchId>` | `/retract` | 撤回已發布的批次（含整串）：刪除各平台上的副本，之後不再同步。X 原文不受影響；Telegram 只能刪 48 小時內的訊息 |

<a id="backfill"></a>
### 補發到新平台

在 `DESTINATIONS` 加了新平台後，之前的推文不會自己跑過去。網頁介面的「補發到新平台」列出已經成功同步到至少一個平台、但還沒發到某些平台的貼文（原文已刪除、仍待審核、或曾在該平台嘗試過的不算）。勾選要補的（可用上方的平台勾選只補其中幾個），按「補發」後會從**最舊的**開始依序發出，讓被引用的推文先到。說說與 Bluesky 會標上原推文的時間（Bluesky 會顯示為回溯日期的貼文）；dvd.chat 與 Telegram 沒辦法回溯，會以補發當下的時間出現。

補發只建立新平台的發布工作，已經發過的平台不會重發；發失敗時和一般工作一樣在「需要處理」裡重試。

<a id="telegram"></a>
### Telegram

指令只接受 `TELEGRAM_OWNER_ID` 在私聊下達，且需 `live` + `TELEGRAM_POLL_COMMANDS=true`。除上表外：

| 指令 | 作用 |
|---|---|
| `/status` | 模式、X session 狀態、任務與近期事件 |
| `/sync` | 立即檢查一次 |
| `/pending` | 列出等待處理的批次、X 提醒、Telegram 刪除失敗與尚未發出的排程（排程可用 `/skip <id>` 取消） |
| `/pause`、`/resume` | 暫停／恢復發布。暫停時照常讀取新貼文、送出待決通知並刪除副本，恢復後才送出累積的貼文 |
| `/map <X_ID> [平台=ID …]` | 查看或設定 @提及映射，例如 `/map alice bluesky=alice.bsky.social` |
| `/maps`、`/unmap <X_ID>` | 列出／刪除映射 |
| `/session` | 更新 X 登入：接著上傳 `x-session.json`（或在檔案說明填 `/session`）。檢查進行中時會等它結束再安裝 |
| `/help` | 顯示所有指令 |

**互動提醒**：沒開自動發到 X 時，偵測到你在其他平台的原生貼文，私聊會收到附「1️⃣ 要發 / 2️⃣ 不發」和「✍️ 開 X 發文視窗」按鈕的訊息；最後一個會打開已填好文字的 X 發文頁，圖片要自己加。按「要發」後**回覆該訊息貼上 X 連結**即登記為鏡像；按「不發」則不同步。訊息會就地更新狀態。

---

<a id="rules"></a>
## 同步規則

### 什麼會被同步

1. 只有 `in_reply_to` 為空的推文能開啟新批次。
2. 從該 root 的**發布時間**起算 `THREAD_WINDOW_SECONDS`（預設 600 秒）窗口，不會因後續回覆而延長。
3. 同一作者、沿直接回覆鏈、且在窗口內的自回覆加入同一批次。批次正在等你決定時（例如長文）也照樣收集，批准後整串一起發。
4. 窗口結束、且**每個下游平台都有近期掃描**後才封存；封存後才發布。

### 不同步與特殊處理

| 情況 | 判定 |
|---|---|
| 回覆他人 | `reply_to_other`，忽略 |
| 晚發的自回覆（超過 root 窗口） | `skipped_late_self_reply` |
| 回覆一串早已同步完成的舊推文 | `self_reply_outside_new_batch` |
| 自回覆的上一則從未被收集到 | `self_reply_outside_new_batch`，並記一筆 `warn` 說明收集缺口 |
| 串文分支（非線性） | 保留待審，不強行攤平 |
| 轉貼、非公開（含受保護帳號）、超過 4 個附件 | 保留或忽略，不會靜默降級 |
| <a id="quotes"></a>引用推文 | 會同步你的引用評論：引用的是自己已同步的推文時，改引用下游的那份副本；否則在底部附一行可點的「引用 某某 的推文」。Telegram 會把被引用的推文顯示成可以直接打開閱讀的文章卡片（Instant View，由 FxEmbed 的 `i.fixupx.com` 提供）；貼文自己有圖片、影片，或標了敏感時只有連結，沒有卡片。Argon 改用收合的抽屜，點開就是被引用推文的全文與媒體，見[說明](docs/configuration.md) |
| 影片、GIF | `VIDEO_ENABLED=true`、每支都解析得到 MP4、長度 ≤140 秒才同步；否則保留並說明理由。GIF 在 X 上本身就是 MP4，照影片流程同步：Bluesky 以 GIF 呈現（`presentation: gif`）、Telegram 單獨一個時用 `sendAnimation`（相簿裡則當影片）、Sharkey 上傳 MP4。 |
| 圖片與影片混合 | 照原順序同步：Telegram 一個相簿、Sharkey 一則 note；Bluesky 不能混放，連續圖片共用一則、每支影片各一則，依序接成串文 |
| 投票 | 見[會做與不會做](#scope)；資料不完整／已過期／敏感才保留 |
| 敏感內容（標了敏感的媒體、來源 CW） | 照常同步，見下方 |
| 你手動貼到 X 的鏡像 | `manual_mirror`，不同步 |

<a id="deletes"></a>
**刪除同步**（以下以 X 為例；Bluesky、dvd.chat、Argon 的原文用官方 API 查，時程相同）：X 沒有刪除通知，所以已同步的推文會重新開啟貼文頁確認：距上次檢查超過推文年齡的 1/10（至少 5 分鐘）就再查一次，30 天後停止。Telegram 副本另以每個發送步驟的送達時間計算，第 47 小時優先重查原文，不受每輪普通檢查 5 則或原文 30 天的限制；每分鐘檢查是否有到期的期限：只開到期貼文的頁面、不捲動時間軸，並先以上次掃描看到的最新推文確認讀取正常；失敗時 5 分鐘後再試。舊的送達紀錄使用步驟開始時間。X 明確回答該則貼文不存在才算刪除——而且同一輪必須先查到一則時間軸上確定還在的推文，頁面改版、被限速、登入失效或回應帶有錯誤都不會誤刪任何東西。判定刪除後，該推文在各平台的副本（含 Bluesky 指向它的原文連結）會優先排入 `retract` 工作刪除；串文中只刪掉那一則，其他則保留。還沒同步出去的則不會再發：等待窗口內的貼文若從時間軸上消失，封存前就會先向 X 確認；連 X 都問不到時先不發，過久才轉給你決定。

Telegram 只允許 bot 刪 48 小時內的訊息。刪除失敗會保留失敗狀態，進入網頁「等你決定」與 Telegram `/pending`，並提供訊息連結（相簿逐則列出）、「重試」、「取消」與「我已手動刪除」。手動刪除全部訊息後再確認，才會將工作記為完成並移出待決；取消只停止重試，仍保留副本紀錄。私聊與一般群組無法產生這種訊息連結，會顯示提示。服務停機、X 掃描或貼文頁讀取失敗仍可能錯過刪除期限；第 47 小時檢查也無法預知之後才刪除的原文。

**編輯同步**（只有 X 的原文）：X 的編輯會產生一則新推文（新 ID），舊版仍讀得到。還沒發出前編輯，新版會直接取代舊版在串文中的位置。發出後才編輯：

- **Telegram、Sharkey、Argon** 直接改原本那則的內容，按讚、回覆和留言都保留，Telegram 也不會再通知一次。
- **Bluesky** 沒有編輯功能，會刪掉那一則和它後面的串文，再從新版接著重發；前面的不動，被重發的貼文會失去原本的按讚和回覆。
- 有些改動無法就地完成，Telegram 和 Sharkey 也會從那一則開始刪除重發：Telegram 換了圖片或影片，或長文編輯後分成的則數變了。
- 改不了或刪不掉時（例如 Telegram 超過 48 小時不能刪）會保留舊版並通知你，不會重複發文；處理後按重試即可。
- 新版需要你確認才能發（例如改成長文）時，保留已發出的舊版並通知你。

你已略過、撤回或標記為手動鏡像的，編輯後維持原決定。因為太長而等你確認的貼文，改短後會自動恢復同步；因為其他原因無法同步的，編輯後即使可以發了，也會先通知你，等你批准才發，因為你可能已經手動貼過。

**敏感內容**：Bluesky 每段加 selfLabels＋CW 文字、Sharkey 每段加 CW＋敏感檔案、Telegram 正文與媒體加 spoiler、Argon 說說整則包進可展開的區塊。來源沒有 CW 時使用「來源標記為敏感內容」。敏感標記不會解除非公開或不支援媒體的限制；敏感投票不會在 Telegram 發布（無法對題目防雷）。Bluesky 的媒體遮蔽依讀者設定，純文字只保留可見 CW、不保證折疊。X 偵測只涵蓋頁面可見的警告。詳見[敏感內容同步說明](docs/configuration.md#敏感內容如何同步)。

<a id="mentions"></a>
### @提及

只處理 X 頁面上**真的是帳號連結**的提及（顯示文字與連結路徑一致、位於貼文本體）。純文字 `@某人`、引用推文裡的提及都不算。

- 沒映射 → 換成 `https://x.com/帳號`，下游不會誤當成自己站上的帳號。
- 有映射 → Bluesky 用完整 handle（發布時查 DID 寫入 mention facet）、Sharkey 用 `@user` 或 `@user@host`、Telegram 用 `@username`。

用 `/map`、`/maps`、`/unmap` 管理（格式與驗證規則見[設定文件](docs/configuration.md#mentions)）。映射只影響之後的發布；已開始送出的工作沿用當時的版本，不會因改設定而漏送或重送。

<a id="echo"></a>
### 防回音

程式自己發出去的副本用貼文 ID 認出來，不會再同步。正在發送、還沒記下 ID 的那段時間，該平台上新出現的貼文會等下一輪再看。以下說的是**你自己手動**貼到別處的情況，以 X 為例，其他來源的規則相同。

你在 Bluesky／dvd.chat 發原生貼文時，工具**先寫入資料庫再發 Telegram 提醒**，並建立一筆 pending mirror（文字指紋＋媒體指紋，有效 72 小時）。

只有「你可能還在手動搬到 X」的貼文才是候選：首次掃描下游帳號時，最近 72 小時的公開原創主文也會加入比對，但不會自動補發。已配對到某則 X 貼文的會退出對 X 的比對。

X 出現新批次時：

| 證據 | 結果 |
|---|---|
| 已透過互動提醒或 `/mirror <id> <X_URL>` 登記過該 X 貼文 ID | 判定鏡像，忽略且不通知（確定性比對） |
| 正規化文字完全相同、媒體指紋相容、文字 ≥20 UTF-8 位元組（約 7 個中文字），且**只有唯一**候選 | 判定鏡像，不同步 |
| 部分相似、媒體不一致或沒雜湊、文字相同但太短（如「早安」）、多個候選 | `mirror_review`，**暫停並通知你** |
| 沒有文字的純圖片貼文 | 比對圖片內容：確定都不同就正常同步；相近，或有圖片讀不到，仍暫停並通知你 |
| 完全沒有證據 | 視為 X 原生內容，正常同步 |

> 寧可多問你一次，也不要重複發一篇。

暫停的通知有「發送到其他平台」「略過」「這是我手動鏡像的」三個按鈕。按「這是我手動鏡像的」後，通知會原地改列出候選的下游貼文（文字最像的在前，最多 5 則按鈕，附平台與時間），**點你搬到 X 的那一則**即登記鏡像；都不是就按「都不是，只標記為手動鏡像」，按錯了按「返回」回到原本三個選項。一則 X 對應多則下游時，也可以回覆通知貼上多個 `mirror:…` 代碼。

---

<a id="state"></a>
## 資料與狀態

SQLite 在 `DATA_DIR/crosspost.sqlite`（WAL、權限 600；更新程式後會自動升級並先留備份，[說明](docs/configuration.md#maintenance)），媒體快取在 `DATA_DIR/media`，X profile 在 `DATA_DIR/x-profile`。

| 工作狀態 | 意義 |
|---|---|
| `pending` / `running` | 等待中／執行中 |
| `succeeded` | 已送達 |
| `failed` | 明確被拒絕，可安全 `retry` |
| `unknown` | **送出結果不明**（連線中斷、程序中途停止）。不會自動重試：遠端沒發出就 `reconcile`，已發出就 `cancel` |
| `review` | 等待你決定 |
| `cancelled` | 已放棄 |

確定還沒送出就失敗的（下載媒體逾時、DNS 失敗、上傳媒體時平台回 429／5xx），會自動重試到 `MAX_ATTEMPTS` 次，用完才通知你。

已成功的子步驟有記錄，重試**不會重複發送**。程序在送出途中中斷時，下次啟動會把該工作標為 `unknown` 而不是重播。

---

<a id="media"></a>
## 媒體與網路

- 預設只支援**靜態圖片**，每篇最多 20 張（X 的上限）；平台一則收不下時，其餘的依原順序發成只有圖片的回覆、接在主文下方（每則上限：Argon 20、Sharkey 16、Telegram 10、Bluesky 10）。依平台限制壓縮（Bluesky 上限 2 MB），先轉正、移除 EXIF，透明圖保留 PNG、其餘轉 JPEG。
- 動態圖片檔（APNG 等）不處理。`VIDEO_ENABLED=true` 時，影片與 GIF 從 X 頁面資料取能塞進 `MAX_DOWNLOAD_BYTES` 的最高畫質 MP4，經 FFmpeg 轉碼後同步，可與圖片或其他影片混在同一則（合計最多 20 個，同樣依上述各平台上限分成回覆，[限制](docs/configuration.md#video)）。

API、媒體下載與上傳都經過同一個受保護的 HTTP 通道：

- 只允許 `http`／`https`；帶憑證與變更性請求**必須** HTTPS。
- 拒絕 localhost、環回、私有、link-local、保留與雲端 metadata 位址（IPv4／IPv6）。
- DNS 解析出的**所有**位址都必須公開，連線綁定到已驗證位址（防 DNS rebinding）。
- 每次重導向重新驗證；不跨來源轉送憑證；HTTPS 不得降級。
- 限制逾時、回應大小與解壓後大小；本機檔案只能讀 `DATA_DIR/media`。

X 瀏覽器不走這個通道，另有網域與唯讀方法限制。

---

<a id="deploy"></a>
## 部署（Oracle ARM64 / Debian）

**systemd**：用部署腳本，先 `--dry-run` 看它會做什麼。更新前會自動備份資料目錄；完整說明見 [`deploy/README.md`](deploy/README.md)。

```bash
sudo bash deploy/install.sh install --dry-run
sudo bash deploy/install.sh install
```

**Docker**：容器內需設 `HOST=0.0.0.0` 與 32 字元以上的 `WEB_TOKEN`、資料目錄要讓 UID 10001 可寫，細節見 [Docker 部署](docs/configuration.md#docker)。

```bash
cp .env.example .env && vi .env
docker compose up -d --build
docker compose logs -f bridge
```

收到 SIGTERM 後程式會停止新輪詢、等現有工作與瀏覽器收尾、釋放資料目錄鎖再退出。

### 把 X 登入帶到伺服器

VPS 通常開不了可見瀏覽器，所以**在本機登入、匯出 session 再帶過去**。session 檔等同你的 X 登入憑證，請當密碼保管。

```bash
# 本機（有桌面環境）
npm run cli -- login
npm run cli -- export-session          # 寫到 X_SESSION_FILE（預設 data/x-session.json）
```

**方式 A — SSH 傳輸（建議）**

```bash
scp data/x-session.json user@host:/path/to/data/x-session.json
# 伺服器上，先停止服務，用服務帳號與同一份設定執行：
npm run cli -- import-session
```

**方式 B — Telegram 上傳（方便，但有取捨）**：在 bot 私聊先傳 `/session`，五分鐘內上傳 `x-session.json`（或在檔案說明填 `/session`）。伺服器在 `live` 且啟用指令輪詢時會驗證（格式、有效 cookie、≤256KB）、安裝並嘗試刪除該訊息。只接受 owner 本人在私聊上傳；沒下指令也沒填說明的檔案不會安裝。
> 經 Telegram 傳輸代表 Telegram 伺服器與持有 bot token 者理論上能看到內容。不能接受就用方式 A。

session 過期或被要求重新驗證時，重跑本機 `login` + `export-session` 再傳一次。權限與安全細節見 [X 登入與 session 安全](docs/configuration.md#x-session)。

---

<a id="limits"></a>
## 已知限制

- **掃描積壓**：長時間沒讀到 X（停機、登入失效）後，會自動多捲動幾輪補讀；仍然讀不到的時段會通知你，那段期間的貼文不會同步。
- **X 前端改版可能讓選擇器失效。** 讀取解析失敗時保留檢查點並回報錯誤，不會誤判成「沒有新內容」。
- **Telegram 頻道內的回覆外觀**受頻道設定與 linked discussion 影響。工具保證送出正確的 reply 參照，實際呈現請在你的頻道驗證一次。
- **dvd.chat 的上傳上限**由實例與角色政策決定，程式不寫死，以伺服器回應為準。
- **影片**：X 的頁面資料未公開文件化，解析失敗（推文已刪、格式改變、只有 HLS）就保留為 `x_video_has_no_downloadable_source`；之後的掃描若讀到網址，會改為可發布並通知你，但不會自動發出（你可能已手動貼過）；超過 140 秒在下載前以 `video_exceeds_duration_limit` 保留。
- **網頁介面**的排程可以是單則或最多 25 則的串文，每則最多 4 個附件；尚未發出的排程可以編輯。附件影片需要 `VIDEO_ENABLED=true`，單檔不超過 `MAX_DOWNLOAD_BYTES`、長度 ≤140 秒。
- **資料保存**：事件保留 30 天（至少留最新 500 筆）；轉檔影片與未再使用的排程圖片 3 天後清除。

---

<a id="dev"></a>
## 開發

```bash
npm run check   # tsc --noEmit
npm test        # node:test
npm run verify  # check + test + build
```

測試不需要網路與帳號，也不會發送任何訊息。X 發文的測試會用本機的 Chromium 系瀏覽器開啟假的 X 頁面；沒裝瀏覽器就略過。
