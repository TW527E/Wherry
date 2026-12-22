import { z } from 'zod';
import { PlatformError } from './platforms/parse.js';
import type { PollSnapshot, SourcePost } from './types.js';

export const pollSnapshotSchema = z.object({
  options: z.array(z.object({
    text: z.string().min(1).max(200).refine(text => Boolean(text.trim())),
    percentage: z.number().finite().min(0).max(100).optional(),
  })).min(2).max(4),
  status: z.enum(['open', 'closed', 'unknown']),
  capturedAt: z.string().datetime(),
  expiresAt: z.string().datetime().optional(),
  expiresAtEstimated: z.boolean().optional(),
  totalVotes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  totalVotesText: z.string().min(1).max(120).optional(),
  statusText: z.string().min(1).max(120).optional(),
}).superRefine((poll, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (poll.expiresAtEstimated && !poll.expiresAt) fail('An estimated deadline requires expiresAt');
  if (poll.expiresAt && poll.status === 'open') {
    const span = Date.parse(poll.expiresAt) - Date.parse(poll.capturedAt);
    if (span <= 0 || span > 7 * 86400_000) fail('An open X poll must end within seven days of capture');
  }
  const percentages = poll.options.flatMap(o => o.percentage === undefined ? [] : [o.percentage]);
  if (percentages.length && percentages.length !== poll.options.length) fail('Poll results must cover every option');
  if (percentages.length === poll.options.length) {
    const sum = percentages.reduce((a, b) => a + b, 0);
    if (sum !== 0 && Math.abs(sum - 100) > poll.options.length * 0.5 + 0.01) fail('Poll percentages are incomplete or inconsistent');
    if (poll.totalVotes === 0 && sum !== 0) fail('A zero-vote poll cannot have nonzero results');
    if (sum === 0 && (poll.totalVotes ?? 0) > 0) fail('A poll with votes cannot have all-zero results');
  }
});

export function xPollUrl(post: SourcePost): string | undefined {
  if (post.platform !== 'x' || !/^[A-Za-z0-9_]{1,15}$/.test(post.authorId) || !/^[1-9]\d{0,24}$/.test(post.id)) return;
  return `https://x.com/${post.authorId}/status/${post.id}`;
}

export function nativePollPayload(poll: PollSnapshot, destination: 'sharkey' | 'telegram', now = Date.now()): { choices: string[]; multiple: false; expiresAt: number } {
  const parsed = pollSnapshotSchema.safeParse(poll);
  if (!parsed.success) throw new PlatformError('Poll options or source metadata are incomplete', { code: 'InvalidPoll' });
  const source = parsed.data;
  if (source.status !== 'open') throw new PlatformError('The X poll is not confirmed open; it will not be reopened', { code: 'PollNotOpen' });
  if (!source.expiresAt) throw new PlatformError('The X poll deadline is unavailable; no duration will be invented', { code: 'PollDeadlineUnknown' });
  const expiresAt = Date.parse(source.expiresAt);
  if (!Number.isFinite(now) || Date.parse(source.capturedAt) > now + 60_000) throw new PlatformError('Poll capture clock is invalid', { code: 'InvalidPollClock' });
  if (expiresAt <= now) throw new PlatformError('The X poll expired before delivery; it will not be reopened', { code: 'PollExpired' });
  if (destination === 'telegram' && (Math.floor(expiresAt / 1000) - Math.ceil(now / 1000) < 5 || expiresAt - now > 2_628_000_000)) {
    throw new PlatformError('The remaining poll duration is outside Telegram limits', { code: 'PollDeadlineUnsupported' });
  }
  const choices = source.options.map(o => o.text);
  const limit = destination === 'sharkey' ? 50 : 100;
  if (choices.some(c => Array.from(c).length > limit) || new Set(choices).size !== choices.length) {
    throw new PlatformError(`${destination} poll choices must be distinct and no longer than ${limit} characters; choices will not be truncated`, { code: 'PollChoicesUnsupported' });
  }
  return { choices, multiple: false, expiresAt };
}

export function formatXPoll(poll: PollSnapshot, url: string, platform = 'Bluesky'): string {
  const s = pollSnapshotSchema.parse(poll);
  const status = { open: '進行中', closed: '已結束', unknown: '狀態未提供' }[s.status];
  const lines = [
    `${platform} 不支援原生投票；請前往 X 參與。`,
    `🗳️ X 投票（${status}；擷取時快照）`,
    ...s.options.map((o, i) => `${i + 1}. ${o.text}${o.percentage === undefined ? '' : ` — ${o.percentage}%`}`),
  ];
  if (s.totalVotes !== undefined) lines.push(`總票數：${s.totalVotes}`);
  else if (s.totalVotesText) lines.push(`票數顯示：${s.totalVotesText}`);
  if (s.statusText) lines.push(`原站狀態：${s.statusText}`);
  if (s.expiresAt) lines.push(`截止時間${s.expiresAtEstimated ? '（依 X 倒數估算）' : ''}：${s.expiresAt}`);
  if (s.options.every(o => o.percentage === undefined)) lines.push('結果尚未顯示；不推算各選項票數。');
  lines.push(`擷取時間：${s.capturedAt}`, '此處不接受投票，也不自動更新結果。', `前往 X 投票／查看最新結果：${url}`);
  return lines.join('\n');
}
