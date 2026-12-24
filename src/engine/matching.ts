import { hashDistance } from '../media.js';
import type { Store } from '../store.js';
import { normalizeText, similarity } from '../text.js';
import type { Attachment, SourcePost } from '../types.js';

/** Recognises a post the owner copied over by hand, so it is not synced back. */
// UTF-8 bytes so CJK sentences (~3 bytes/char) and Latin phrases share a comparable floor.
const MIRROR_MATCH_MIN_TEXT_BYTES = 20;
const DIFFERENT_PHOTO_BITS = 24;

export const photoKey = (a: Attachment): string => a.path ?? a.url ?? '';

function compatibleMedia(a: Attachment[], b: Attachment[]): 'same' | 'possible' | 'different' {
  if (!a.length && !b.length) return 'same';
  if (a.length !== b.length) return 'different';
  if (a.every((m, i) => m.sha256 && b[i]?.sha256 === m.sha256)) return 'same';
  return a.some((m, i) => m.kind !== b[i]?.kind) ? 'different' : 'possible';
}

export type PhotoHashes = ReadonlyMap<string, bigint>;
function photosDiffer(a: Attachment[], b: Attachment[], hashes: PhotoHashes): boolean {
  const left = a.map(item => hashes.get(photoKey(item))), right = b.map(item => hashes.get(photoKey(item)));
  return left.length > 0 && right.length > 0
    && left.every(x => x !== undefined && right.every(y => y !== undefined && hashDistance(x, y) > DIFFERENT_PHOTO_BITS));
}

export interface MirrorDecision { state: 'none' | 'match' | 'review'; mirrorId?: string; reason: string }
export function decideMirror(posts: SourcePost[], candidates: ReturnType<Store['mirrors']>, hashes: PhotoHashes = new Map()): MirrorDecision {
  const text = normalizeText(posts.map(p => p.text).join(''));
  const spaced = normalizeText(posts.map(p => p.text).join('\n'));
  const media = posts.flatMap(p => p.attachments);
  const mediaHashes = new Set(media.map(a => a.sha256).filter((h): h is string => Boolean(h)));
  const postHasPoll = posts.some(p => p.poll || p.pollData);
  const exact: string[] = [];
  let possible = false;
  for (const candidate of candidates) {
    const expected = normalizeText(candidate.post.text);
    if (!text && photosDiffer(media, candidate.post.attachments, hashes)) continue;
    const textEqual = expected === text || expected === spaced;
    const mediaMatch = compatibleMedia(candidate.post.attachments, media);
    const hasPoll = postHasPoll || candidate.post.poll || candidate.post.pollData;
    const evidence = (Boolean(expected) && Buffer.byteLength(expected, 'utf8') >= MIRROR_MATCH_MIN_TEXT_BYTES)
      || (media.length > 0 && mediaMatch === 'same');
    if (textEqual && mediaMatch === 'same' && evidence && !candidate.expired && !hasPoll) { exact.push(candidate.id); continue; }
    const sameMediaHash = mediaHashes.size > 0 && candidate.post.attachments.some(b => Boolean(b.sha256 && mediaHashes.has(b.sha256)));
    const shorter = Math.min(expected.length, spaced.length), longer = Math.max(expected.length, spaced.length);
    const containment = longer > 0 && shorter / longer >= 0.3 && (expected.includes(spaced) || spaced.includes(expected));
    if ((expected && spaced && (similarity(expected, spaced) >= 0.5 || containment))
      || (textEqual && !evidence)
      || (!text && media.length > 0 && candidate.post.attachments.length > 0)
      || sameMediaHash) possible = true;
  }
  if (exact.length > 0) return exact.length === 1 && !possible
    ? { state: 'match', mirrorId: exact[0], reason: 'unique_text_and_media_match' }
    : { state: 'review', reason: 'multiple_possible_manual_mirrors' };
  return possible ? { state: 'review', reason: 'possible_manual_mirror' } : { state: 'none', reason: 'no_mirror_evidence' };
}
