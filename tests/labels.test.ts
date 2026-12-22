import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readableEvent } from '../src/labels.js';

test('event log lines read as zh-Hant, and a line nobody translated stays raw', () => {
  const cases: Array<[string, string]> = [
    ['x: 3 new records from 12 collected; newest=2026-10-01T00:00:00.000Z baseline=2026-09-30T00:00:00.000Z', 'X：讀到 12 則，新增 3 則'],
    ['bluesky: 0 new records from 5 collected (baseline only); newest=(none) baseline=2026-09-30T00:00:00.000Z', 'Bluesky：讀到 5 則，首次掃描，只建立基準'],
    ['sharkey: 0 new records from 5 collected; newest=(none) baseline=2026-09-30T00:00:00.000Z — note incomplete: x', 'Sharkey：讀到 5 則，沒有新貼文；警告：note incomplete: x'],
    ['bluesky: delivered 2 parts', 'Bluesky：已送出 2 則'],
    ['sharkey: HTTP 522', 'Sharkey 發送失敗：HTTP 522'],
    ['sharkey collection failed: HTTP 522', '讀取 Sharkey 失敗：HTTP 522'],
    ['Sealing x:1 with stale downstream mirror data (bluesky, sharkey unreachable); manual-mirror detection may be incomplete', '批次 x:1 已封存，但 Bluesky、Sharkey 連不上，手動鏡像判斷可能不完整'],
    ['X batch held: possible_manual_mirror', 'X 批次暫停：疑似手動鏡像'],
    ['Owner action: skip', '你的操作：略過'],
    ['Housekeeping removed 96 old events, 0 finished bookkeeping entries and 4 unused media files', '定期清理：刪掉 96 筆舊事件、0 筆已完成的紀錄、4 個沒用到的媒體檔'],
    ['bluesky: HTTP 503 (will retry)', 'Bluesky 這次沒發出去，會再重試：HTTP 503'],
    ['telegram: could not remove a copy of a post you withdrew: HTTP 400', 'Telegram：你撤回的貼文刪不掉（Telegram 超過 48 小時只能手動刪）：HTTP 400'],
    ['Owner withdrew x:1 from bluesky, telegram', '你撤回了一則貼文，正在從 Bluesky、Telegram 刪除'],
    ['Telegram command polling recovered after 3 failures', '又讀得到 Telegram 指令了（之前連續失敗 3 次）'],
    ['Housekeeping failed: disk full', '定期清理失敗：disk full'],
  ];
  for (const [raw, readable] of cases) assert.equal(readableEvent(raw), readable, raw);
  assert.equal(readableEvent('something new nobody translated'), undefined);
});
