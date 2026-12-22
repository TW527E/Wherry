export const LABELS: Record<string, string> = {
  open: '收集串文中', sealed: '已封存', review: '等你決定', mirror: '手動鏡像', ignored: '不同步',
  pending: '等待發送', running: '發送中', succeeded: '已送達', failed: '失敗', unknown: '結果不明', cancelled: '已取消',
  retracted: '已刪除副本',
  baseline: '基準快照', collecting: '收集中', ready: '會同步', manual_mirror: '手動鏡像', mirror_review: '待確認', unsupported: '不支援', deleted: 'X 原文已刪除或編輯',
  animated_video_not_supported: 'GIF 動畫不支援',
  branch_in_thread: '串文出現分支',
  collected_before_mixed_media: '升級前收集的圖片影片混合貼文，媒體可能不完整，請手動發布',
  collecting_initial_thread: '串文窗口內，等待自回覆',
  empty_content: '沒有內容',
  first_snapshot_no_backfill: '首次掃描前的舊貼文，不回填',
  ignored_native_non_root_or_private: '回覆或非公開貼文',
  incomplete_metadata: '貼文資料不完整',
  initial_self_thread: '新串文',
  local_schedule: '本地排程',
  local_scheduled: '本地排程',
  long_x_post_requires_manual_review: '長文，確認後會自動分段發布',
  manual_mirror_registered: '已登記手動鏡像',
  manual_x_reminder: '已提醒你手動發到 X',
  more_than_four_images: '附件超過 4 個',
  more_than_twenty_attachments: '附件超過 20 個',
  multiple_possible_manual_mirrors: '有多則可能是手動鏡像',
  native_relationship_unknown: '無法判斷回覆關係',
  no_mirror_evidence: '新內容',
  non_public_content: '非公開內容',
  only_static_images_or_video: '只支援靜態圖片與影片',
  outbound_known: '本程式同步過去的貼文',
  outbound_possible: '疑似本程式同步的貼文（發送結果未確認）',
  owner_confirmed_new_content: '你已批准',
  already_decided: '你已經決定過了，不用再通知',
  owner_override: '你已手動處理',
  owner_retracted: '你已撤回，其他平台的副本會刪除',
  schedule_replaced: '已改成編輯後的版本',
  owner_manually_deleted: '你已確認手動刪除 Telegram 副本',
  parent_author_unknown: '無法判斷回覆對象',
  poll_details_unavailable: '投票資料不完整',
  poll_not_supported: '此來源的投票不支援',
  poll_source_url_invalid: '投票原文連結無效',
  possible_manual_mirror: '疑似手動鏡像',
  reply_relationship_unknown: '無法判斷回覆關係',
  root: '串文第一則',
  reply_to_other: '回覆他人',
  repost_or_non_public: '轉貼或非公開',
  scheduled_no_x_url_yet: '本地排程',
  self_reply_outside_new_batch: '回覆舊串文',
  skipped_late_self_reply: '晚發的自回覆（超過串文窗口）',
  source_clock_invalid: '來源時間異常',
  thread_closed: '串文已收齊',
  thread_is_not_linear: '串文有分支，不自動攤平',
  unique_text_and_media_match: '與你的下游貼文相同',
  video_exceeds_duration_limit: '影片超過 140 秒',
  video_must_be_the_only_attachment: '影片不能與其他附件混用',
  video_poster_repaired: '原本把影片封面誤判成圖片，已修正，可以發布',
  video_source_recovered: '已讀到影片的下載網址，可以發布',
  video_sync_disabled: '影片同步未啟用',
  x_post_deleted: 'X 原文已刪除，其他平台的副本也會刪除',
  x_edit_not_synced: '發出後才在 X 編輯，新版無法自動替換，其他平台仍是舊版',
  x_edit_replaced: 'X 原文已編輯，已換成新版',
  x_edit_publishable: '編輯後的版本可以發布了',
  x_post_edited: 'X 原文已編輯，舊版的副本會刪除（新版另外同步）',
  x_post_unconfirmed: '時間軸上看不到，也無法向 X 確認原文還在不在',
  'Batch no longer approved for publication': '這批已經不發了',
  x_video_has_no_downloadable_source: '沒能從 X 讀到影片的下載網址',
};

export function describe(code: string | undefined): string {
  if (!code) return '';
  return LABELS[code] ? `${LABELS[code]}（${code}）` : code;
}

export function ago(iso: string): string {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return !(minutes >= 1) ? '剛剛' : minutes < 60 ? `${minutes} 分鐘前` : minutes < 1440 ? `${Math.round(minutes / 60)} 小時前` : `${Math.round(minutes / 1440)} 天前`;
}

/** Added to a quote's link when some of the quoted media is missing. */
export const QUOTE_MEDIA_MISSING = '（有圖片或影片沒收錄）';

export const PLATFORM_NAMES: Record<string, string> = { x: 'X', bluesky: 'Bluesky', sharkey: 'Sharkey', telegram: 'Telegram', argon: 'Argon 說說', local: '本地排程' };
const P = (platform: string): string => PLATFORM_NAMES[platform] ?? platform;
const L = (code: string): string => LABELS[code] ?? code;
const ACTIONS: Record<string, string> = { approve: '批准發布', skip: '略過', mirror: '標記為手動鏡像' };

// Order matters: generic `platform: error` patterns stay last.
const EVENTS: Array<[RegExp, (...m: string[]) => string]> = [
  [/^\[preview\] (\w+) (part|footer): ([\s\S]*)$/, (d, k, t) => `預覽：本來會發到 ${P(d)} 的${k === 'footer' ? '頁尾' : '內容'}：${t}`],
  [/^(\w+): (\d+) new records from (\d+) collected( \(baseline only\))?; newest=\S+ baseline=\S+(?: — ([\s\S]*))?$/,
    (p, added, seen, base, warn) => `${P(p)}：讀到 ${seen} 則，${base ? '首次掃描，只建立基準' : added === '0' ? '沒有新貼文' : `新增 ${added} 則`}${warn ? `；警告：${warn}` : ''}`],
  [/^(\w+): delivered (\d+) parts$/, (d, n) => `${P(d)}：已送出 ${n} 則`],
  [/^\[preview\] (\w+) edit: ([\s\S]*)$/, (d, t) => `預覽：本來會把 ${P(d)} 上的內容改成：${t}`],
  [/^\[preview\] (\w+) delete: /, d => `預覽：本來會刪除 ${P(d)} 上的副本`],
  [/^X post (\d+) was edited \(now (\d+)\) before it went out/, id => `X 原文 ${id} 在發出前編輯過，已換成新版`],
  [/^X post (\d+) was edited \(now (\d+)\) after it went out; bringing/, id => `X 原文 ${id} 在發出後編輯過，正在把其他平台上的副本更新成新版`],
  [/^(\w+): updated (\d+) parts to the edited version$/, (d, n) => `${P(d)}：已把 ${n} 則改成編輯後的內容`],
  [/^(\w+): could not edit a copy of a post edited on X: ([\s\S]*) \(will retry\)$/, (d, e) => `${P(d)}：暫時改不了內容，會再重試：${e}`],
  [/^(\w+): could not edit a copy of a post edited on X: ([\s\S]*)$/, (d, e) => `${P(d)}：X 原文已編輯，但這裡的內容改不了，仍是舊版；可以按重試，或自己處理：${e}`],
  [/^X post (\d+) was edited \(now (\d+)\) after it went out; its copies could not/, (_id, latest) => `有一則在發出後才編輯（https://x.com/i/status/${latest}），新版無法自動替換，其他平台仍是舊版；需要的話請自己處理`],
  [/^The edited version of held X post (\d+) can be published now\..* send \/approve (\S+) to publish it$/, (id, batch) => `先前擋下的 X 貼文 ${id} 編輯後可以發布了。如果你還沒手動貼過，傳送 /approve ${batch} 即可發布`],
  [/^X post (\d+) was edited \(now (\d+)\); removing its copies from (.+)$/, (id, latest, list) => `X 原文 ${id} 已編輯為 ${latest}，${list.startsWith('nowhere') ? '舊版還沒同步出去，不會再發' : `正在刪除 ${list.split(', ').map(P).join('、')} 上的舊版副本`}`],
  [/^X post (\d+) was deleted; removing its copies from (.+)$/, (id, list) => `X 原文 ${id} 已刪除，${list.startsWith('nowhere') ? '還沒同步出去，不會再發' : `正在刪除 ${list.split(', ').map(P).join('、')} 上的副本`}`],
  [/^(\w+): removed the copies of a post deleted on X$/, d => `${P(d)}：已刪除 X 原文已刪的副本`],
  [/^(\w+): removed the copies of a post you withdrew$/, d => `${P(d)}：已刪除你撤回的貼文`],
  [/^(\w+): could not remove a copy of a post (?:deleted on X|edited on X|you withdrew): ([\s\S]*) \(will retry\)$/, (d, e) => `${P(d)}：副本暫時刪不掉，會再重試：${e}`],
  [/^(\w+): could not remove a copy of a post you withdrew: ([\s\S]*)$/, (d, e) => `${P(d)}：你撤回的貼文刪不掉（Telegram 超過 48 小時只能手動刪）：${e}`],
  [/^(\w+): could not remove a copy of a post edited on X: ([\s\S]*)$/, (d, e) => `${P(d)}：X 原文已編輯，但舊版刪不掉，所以新版還沒發（Telegram 超過 48 小時只能手動刪；刪掉後按重試就會發新版）：${e}`],
  [/^(\w+): could not remove a copy of a post deleted on X: ([\s\S]*)$/, (d, e) => `${P(d)}：X 原文已刪，但副本刪不掉（Telegram 超過 48 小時只能手動刪）：${e}`],
  [/^The video of held X post (\d+) can be downloaded now\..* send \/approve (\S+) to publish it$/, (id, batch) => `先前擋下的 X 影片貼文 ${id} 現在讀得到影片了。如果你還沒手動貼過，傳送 /approve ${batch} 即可發布`],
  [/^X posts between (\S+) and (\S+) were out of reach/, (from, to) => `X 在 ${from} 到 ${to} 之間的貼文太多，沒能全部讀到，沒讀到的不會同步；還需要的請自己貼到其他平台`],
  [/^X deletion check skipped/, () => '這次沒檢查 X 原文是否被刪：連一則確定存在的貼文都無法從 X 確認'],
  [/^(\w+) collection failed: ([\s\S]*)$/, (p, e) => `讀取 ${P(p)} 失敗：${e}`],
  [/^Service started in (\w+) mode on \S+$/, m => `服務已啟動（${m === 'live' ? '正式模式' : '預覽模式'}）`],
  [/^Service cycle failed: ([\s\S]*)$/, e => `定期檢查失敗：${e}`],
  [/^Startup cycle failed: ([\s\S]*)$/, e => `啟動後第一次檢查失敗：${e}`],
  [/^Background task failed: ([\s\S]*)$/, e => `背景工作失敗：${e}`],
  [/^Telegram update handling failed: ([\s\S]*)$/, e => `處理 Telegram 訊息失敗：${e}`],
  [/^Telegram command polling failed: ([\s\S]*)$/, e => `讀取 Telegram 指令失敗：${e}`],
  [/^Telegram command polling recovered after (\d+) failures$/, n => `又讀得到 Telegram 指令了（之前連續失敗 ${n} 次）`],
  [/^Telegram command failed: ([\s\S]*)$/, e => `Telegram 指令執行失敗：${e}`],
  [/^Telegram setMyCommands failed: ([\s\S]*)$/, e => `設定 Telegram 指令選單失敗：${e}`],
  [/^Telegram reminder update failed; saved choice will be retried: ([\s\S]*)$/, e => `更新 Telegram 提醒失敗，會再重試：${e}`],
  [/^Telegram deletion notice update failed: ([\s\S]*)$/, e => `更新 Telegram 刪除通知失敗：${e}`],
  [/^(\S+) is still unpublished (\d+) min after it should have sealed: no fresh enough (\w+) scan/, (b, min, p) => `批次 ${b} 已經比預定晚了 ${min} 分鐘還沒發出：一直讀不到 ${P(p)} 的最新內容。要現在就發，傳送 /approve ${b}`],
  [/^Removed a video poster the X collector had stored as a photo/, () => '已清掉誤存成照片的影片封面，這則恢復為單純的影片貼文'],
  [/^Telegram review notice update failed; will retry: ([\s\S]*)$/, e => `更新 Telegram 待決通知失敗，會再重試：${e}`],
  [/^Could not delete uploaded session message: ([\s\S]*)$/, e => `無法刪除你上傳的 session 訊息：${e}`],
  [/^X session uploaded via Telegram for @(\S*); authenticated=(\w+); messageDeleted=(\w+)$/,
    (h, ok, del) => `已透過 Telegram 安裝 @${h} 的 X session，${ok === 'true' ? '驗證成功' : '但驗證沒通過'}${del === 'true' ? '' : '（上傳的訊息沒刪掉，請手動刪除）'}`],
  [/^X session upload failed: ([\s\S]*)$/, e => `X session 上傳失敗：${e}`],
  [/^Housekeeping removed (\d+) old events, (\d+) finished bookkeeping entries and (\d+) unused media files$/,
    (e, s, m) => `定期清理：刪掉 ${e} 筆舊事件、${s} 筆已完成的紀錄、${m} 個沒用到的媒體檔`],
  [/^Housekeeping failed: ([\s\S]*)$/, e => `定期清理失敗：${e}`],
  [/^Native post held: (\w+)$/, r => `貼文暫停同步：${L(r)}`],
  [/^(\w+) post (\S+) is held for your decision \((\w+)\)/, (p, id, r) => `${P(p)} 貼文 ${id} 等你決定（${L(r)}），處理前不會同步`],
  [/^X self-reply (\S+) continues (\S+), which was never collected/, (id, parent) => `X 自回覆 ${id} 接在沒讀到的貼文 ${parent} 後面，不會同步（可調高 X_MAX_PAGES 或更常檢查）`],
  [/^X self-reply (\S+) came (\d+)s after its thread window closed \(THREAD_WINDOW_SECONDS=(\d+)\)/,
    (id, late, win) => `X 自回覆 ${id} 比串文窗口晚了 ${late} 秒（窗口 ${win} 秒），這則和之後的串文都不會同步`],
  [/^X self-reply (\S+) could not join batch (\S+) \(state (\w+)\)/, (id, b, s) => `X 自回覆 ${id} 無法加入批次 ${b}（${L(s)}），不會同步`],
  [/^Sealing (\S+) with stale downstream mirror data \((.+) unreachable\)/, (b, list) => `批次 ${b} 已封存，但 ${list.split(', ').map(P).join('、')} 連不上，手動鏡像判斷可能不完整`],
  [/^X batch held: (\w+)$/, r => `X 批次暫停：${L(r)}`],
  [/^X batch confirmed as manual mirror of (\d+) downstream/, n => `X 批次已確認是 ${n} 則下游貼文的手動鏡像，不會反向同步`],
  [/^Manual mirror registered after delivery started/, () => '發送開始後才登記手動鏡像；請檢查其他平台的貼文，程式不會自動刪除'],
  [/^Manual X mirror registered/, () => '已登記 X 手動鏡像，待發送的回傳已取消'],
  [/^Owner cancelled a job/, () => '你放棄了一個工作，不會再發送或重試'],
  [/^Owner confirmed the Telegram copies were manually deleted$/, () => '你已確認手動刪除 Telegram 副本，工作已完成'],
  [/^Owner reconciled an unknown delivery/, () => '你確認了結果不明的發送，未確認的部分會重新發送'],
  [/^Owner backfilled \S+ to ([\w, ]+)$/, d => `你把一則已同步的推文補發到 ${d.split(', ').map(P).join('、')}`],
  [/^Owner paused publishing$/, () => '你暫停了發布；讀取照常，刪除副本也照常'],
  [/^Owner resumed publishing$/, () => '你恢復了發布'],
  [/^Owner withdrew \S+ from (.+)$/, list => list === 'a delivery in progress' ? '你撤回了一則正在發送的貼文' : `你撤回了一則貼文，正在從 ${list.split(', ').map(P).join('、')} 刪除`],
  [/^Owner action: (\w+)$/, a => `你的操作：${ACTIONS[a] ?? a}`],
  [/^No publisher configured for (\w+)$/, d => `${P(d)} 沒有設定發布器`],
  [/^Dropped (\d+) baseline history posts/, n => `清掉 ${n} 則誤登記為手動鏡像的舊貼文`],
  [/^(x|bluesky|sharkey|telegram|argon): ([\s\S]*) \(will retry\)$/, (d, e) => `${P(d)} 這次沒發出去，會再重試：${e}`],
  [/^(x|bluesky|sharkey|telegram|argon): ([\s\S]*)$/, (d, e) => `${P(d)} 發送失敗：${e}`],
];

export function readableEvent(message: string): string | undefined {
  for (const [pattern, format] of EVENTS) {
    const match = pattern.exec(message);
    if (match) return format(...match.slice(1).map(v => v ?? ''));
  }
  return undefined;
}
