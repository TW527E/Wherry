import type { AppConfig } from './config.js';
import { Batches } from './engine/batches.js';
import { Composer } from './engine/compose.js';
import { Deletions, type PostState } from './engine/deletions.js';
import { Intake } from './engine/intake.js';
import { Notices } from './engine/notices.js';
import { Owner } from './engine/owner.js';
import { Schedule } from './engine/schedule.js';
import { Sealing } from './engine/sealing.js';
import type { Store } from './store.js';
import type { Transport } from './types.js';

export { collectCycle } from './engine/collect.js';
export { decideMirror } from './engine/matching.js';
export { exceedsXLimit, holdIsApprovable, sourcePostSchema, unsupportedReason } from './engine/rules.js';
export { MAX_SCHEDULED_POSTS } from './engine/schedule.js';
export { Worker } from './engine/worker.js';

/** The way in to everything between reading a post and sending its copies. The work itself is in `engine/`. */
export class Engine {
  private readonly batches: Batches;
  private readonly intake: Intake;
  private readonly sealing: Sealing;
  private readonly deletions: Deletions;
  private readonly schedules: Schedule;
  private readonly owner: Owner;
  private readonly notices: Notices;
  private readonly composer: Composer;

  constructor(readonly store: Store, readonly config: AppConfig, readonly transport: Transport, postState: PostState = async () => undefined) {
    this.batches = new Batches(store, config);
    this.intake = new Intake(store, config, this.batches);
    this.sealing = new Sealing(store, config, transport, this.batches);
    this.deletions = new Deletions(store, config, this.batches, this.intake, postState);
    this.schedules = new Schedule(store, config, this.batches);
    this.owner = new Owner(store, config, this.batches);
    this.notices = new Notices(this.batches);
    this.composer = new Composer(store, config, transport, this.batches, this.notices);
  }

  // Reading
  startSources(...args: Parameters<Intake['startSources']>) { return this.intake.startSources(...args); }
  ingest(...args: Parameters<Intake['ingest']>) { return this.intake.ingest(...args); }
  dropVanished(...args: Parameters<Deletions['dropVanished']>) { return this.deletions.dropVanished(...args); }
  retractDeleted(...args: Parameters<Deletions['retractDeleted']>) { return this.deletions.retractDeleted(...args); }
  telegramDeadlines(...args: Parameters<Deletions['telegramDeadlines']>) { return this.deletions.telegramDeadlines(...args); }
  checkTelegramDeadlines(...args: Parameters<Deletions['checkTelegramDeadlines']>) { return this.deletions.checkTelegramDeadlines(...args); }

  // Sending
  comparePhotos(...args: Parameters<Sealing['comparePhotos']>) { return this.sealing.comparePhotos(...args); }
  sealReady(...args: Parameters<Sealing['sealReady']>) { return this.sealing.sealReady(...args); }
  destinationsFor(...args: Parameters<Batches['destinationsFor']>) { return this.batches.destinationsFor(...args); }
  parts(...args: Parameters<Composer['parts']>) { return this.composer.parts(...args); }

  // What the owner does
  schedule(...args: Parameters<Schedule['schedule']>) { return this.schedules.schedule(...args); }
  action(...args: Parameters<Owner['action']>) { return this.owner.action(...args); }
  setPaused(...args: Parameters<Owner['setPaused']>) { return this.owner.setPaused(...args); }
  registerManualMirror(...args: Parameters<Owner['registerManualMirror']>) { return this.owner.registerManualMirror(...args); }
  confirmReviewMirror(...args: Parameters<Owner['confirmReviewMirror']>) { return this.owner.confirmReviewMirror(...args); }
  backfill(...args: Parameters<Owner['backfill']>) { return this.owner.backfill(...args); }

  // What the owner sees
  holdReason(...args: Parameters<Batches['holdReason']>) { return this.batches.holdReason(...args); }
  heldBatches() { return this.owner.heldBatches(); }
  backfillCandidates(...args: Parameters<Owner['backfillCandidates']>) { return this.owner.backfillCandidates(...args); }
  mirrorCandidates(...args: Parameters<Batches['mirrorCandidates']>) { return this.batches.mirrorCandidates(...args); }
  jobSummary(...args: Parameters<Owner['jobSummary']>) { return this.owner.jobSummary(...args); }
  telegramDeletionLinks(...args: Parameters<Owner['telegramDeletionLinks']>) { return this.owner.telegramDeletionLinks(...args); }
  reviewNoticeText(...args: Parameters<Notices['reviewNoticeText']>) { return this.notices.reviewNoticeText(...args); }
  reviewNoticeButtons(...args: Parameters<Notices['reviewNoticeButtons']>) { return this.notices.reviewNoticeButtons(...args); }
}
