import { cloneNode, Document, Element, Text } from 'domhandler';
import { appendChild, replaceElement, textContent } from 'domutils';
import { childElements, findAll, matches, parseHtml, removeAll } from '../html.js';
import { pollSnapshotSchema } from '../poll.js';
import type { PollOption, PollSnapshot } from '../types.js';

export const X_POLL_SELECTOR = '[data-testid="cardPoll"], [data-testid="pollResults"], [data-testid="pollPercentage"], [data-testid="pollTotalVotes"], [data-testid="pollTimeRemaining"], [role="radiogroup"], [role="group"] [role="radio"]';
const MAX_POLL_HTML_BYTES = 256_000;
const percentagePattern = /^(\d{1,3}(?:[.,]\d+)?)\s*[%％]$/u;
const countPattern = /^(\d+|\d{1,3}(?:,\d{3})+)\s*(?:votes?|票|票の投票)$/iu;
const votesPattern = /^(?:\d[\d.,\s]*[KMB萬万億亿]?\s*(?:votes?|票|票の投票)|\d[\d.,\s]*\s*人已投票)$/iu;
const closedPattern = /^(?:Final results|Poll ended|Voting ended|投票已結束|投票已结束|最終結果|最終結果已出爐|最終結果已出炉|最終結果出爐|最终结果|投票終了|投票は終了しました)$/iu;
const openPattern = /^(?:\d.+\sleft|剩餘.+|剩余.+|剩下.+|還剩.+|还有.+|あと.+|残り.+)$/iu;

const durationUnits: Record<string, number> = {
  day: 86400, days: 86400, d: 86400, 天: 86400, 日: 86400,
  hour: 3600, hours: 3600, h: 3600, 小時: 3600, 小时: 3600, 時間: 3600,
  minute: 60, minutes: 60, min: 60, mins: 60, m: 60, 分鐘: 60, 分钟: 60, 分: 60,
  second: 1, seconds: 1, sec: 1, secs: 1, s: 1, 秒: 1,
};

function pollDeadline(statusText: string, capturedAt: string): string | undefined {
  const duration = statusText.normalize('NFKC').replace(/\sleft$|^(?:剩餘|剩余|剩下|還剩|还有|あと|残り)/giu, '').trim();
  let seconds = 0;
  const rest = duration.replace(/(\d+)\s*(days?|hours?|minutes?|mins?|seconds?|secs?|[dhms]|小時|小时|時間|分鐘|分钟|天|日|分|秒)/giu,
    (_m, amount: string, unit: string) => { seconds += Number(amount) * durationUnits[unit.toLowerCase()]!; return ''; });
  if (!/^[\s,、]*$/u.test(rest) || seconds <= 0 || seconds > 7 * 86400 || !Number.isFinite(Date.parse(capturedAt))) return;
  return new Date(Date.parse(capturedAt) + seconds * 1000).toISOString();
}

export interface ParsedXPoll { detected: boolean; pollData?: PollSnapshot }

export function parseXPoll(html: string, capturedAt: string): ParsedXPoll {
  if (Buffer.byteLength(html, 'utf8') > MAX_POLL_HTML_BYTES) return { detected: true };
  const root = parseHtml(html);
  removeAll(root, '[data-testid="quoteTweet"], article article, [data-testid="tweetText"], script, style, svg, [hidden], [aria-hidden="true"]');
  for (const image of findAll(root, 'img[alt]')) {
    const alt = new Element('span', {});
    appendChild(alt, new Text(image.attribs.alt!));
    replaceElement(image, alt);
  }
  const cards = findAll(root, '[data-testid="cardPoll"]');
  if (!cards.length && !findAll(root, X_POLL_SELECTOR).length) return { detected: false };
  if (cards.length > 1) return { detected: true };
  const scope = cards.length ? new Document([]) : root;
  if (cards[0]) appendChild(scope, cards[0]);
  const radios = findAll(scope, '[role="radio"]');
  const lists = findAll(scope, ':is(ul, [role="list"]):not(:is(ul, [role="list"]) *)');
  const results = findAll(scope, '[data-testid="pollResults"]');
  let choices: Element[];
  let resultRows = false;
  if (radios.length) choices = radios;
  else if (cards.length === 1 && lists.length === 1) { choices = childElements(lists[0]!).filter(n => matches(n, 'li, [role="listitem"]')); resultRows = true; }
  else if (results.length === 1) { choices = findAll(results[0]!, 'li, [role="listitem"]'); resultRows = true; }
  else return { detected: true };
  if (choices.length < 2 || choices.length > 4) return { detected: true };

  const text = (node: Element): string => textContent(node).replace(/\s+/gu, ' ').trim();
  const options: PollOption[] = [];
  let invalid = false;
  choices.forEach((row, index) => {
    const size = row.attribs['aria-setsize'], position = row.attribs['aria-posinset'];
    if ((size !== undefined && Number(size) !== choices.length) || (position !== undefined && Number(position) !== index + 1)) invalid = true;
    const resultNodes = findAll(row, '[data-testid="pollPercentage"]');
    let label: string, percentage: number | undefined;
    if (resultNodes.length === 1) {
      const match = text(resultNodes[0]!).match(percentagePattern);
      if (!match) { invalid = true; return; }
      percentage = Number(match[1]!.replace(',', '.'));
      const clone = cloneNode(row, true);
      removeAll(clone, '[data-testid="pollPercentage"]');
      label = text(clone);
    } else if (resultNodes.length > 1) { invalid = true; return; }
    else if (resultRows) {
      const segments = findAll(row, '[dir]').filter(n => !findAll(n, '[dir]').length);
      const match = segments.length === 2 ? text(segments[1]!).match(percentagePattern) : null;
      if (!match) { invalid = true; return; }
      label = text(segments[0]!);
      percentage = Number(match[1]!.replace(',', '.'));
    } else label = text(row) || (row.attribs['aria-label'] || '').trim();
    if (!label) { invalid = true; return; }
    options.push({ text: label, ...(percentage === undefined ? {} : { percentage }) });
  });
  if (invalid || options.length !== choices.length) return { detected: true };

  removeAll(scope, 'ul, [role="list"], [role="radio"], [data-testid="pollResults"], [role="button"], button');
  const tokens = findAll(scope, '*')
    .filter(n => !childElements(n).length || matches(n, '[data-testid="pollTotalVotes"], [data-testid="pollTimeRemaining"]'))
    .map(text).flatMap(v => v.split(/\s*[·•]\s*/u)).map(v => v.trim()).filter(Boolean);
  const totalTexts = [...new Set(tokens.filter(v => votesPattern.test(v)))];
  const statusTexts = [...new Set(tokens.filter(v => closedPattern.test(v) || openPattern.test(v)))];
  const totalVotesText = totalTexts.length === 1 ? totalTexts[0] : undefined;
  const statusText = statusTexts.length === 1 ? statusTexts[0] : undefined;
  const exactCount = totalVotesText?.match(countPattern);
  const totalVotes = exactCount ? Number(exactCount[1]!.replaceAll(',', '')) : undefined;
  const status = statusText && closedPattern.test(statusText) ? 'closed'
    : statusText && openPattern.test(statusText) ? 'open' : radios.length && !radios.some(n => matches(n, '[aria-disabled="true"], [disabled]')) ? 'open' : 'unknown';
  const expiresAt = status === 'open' && statusText ? pollDeadline(statusText, capturedAt) : undefined;
  const parsed = pollSnapshotSchema.safeParse({
    options, status, capturedAt,
    ...(expiresAt ? { expiresAt, expiresAtEstimated: true } : {}),
    ...(totalVotesText ? { totalVotesText } : {}), ...(statusText ? { statusText } : {}),
    ...(totalVotes !== undefined && Number.isSafeInteger(totalVotes) ? { totalVotes } : {}),
  });
  return parsed.success ? { detected: true, pollData: parsed.data } : { detected: true };
}
