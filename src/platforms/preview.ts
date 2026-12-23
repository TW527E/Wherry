import type { Store } from '../store.js';
import type { Destination, Publisher, RemoteRef } from '../types.js';

/** Stands in for every destination in preview mode: records what would be sent, and sends nothing. */
export class PreviewPublisher implements Publisher {
  constructor(readonly destination: Destination, private readonly store: Store) {}
  async publish(part: { key: string; text: string; isFooter?: boolean }, context: { idempotencyKey: string }): Promise<RemoteRef> {
    const id = `preview:${this.destination}:${context.idempotencyKey}`;
    this.store.event('info', `[preview] ${this.destination} ${part.isFooter ? 'footer' : 'part'}: ${part.text.slice(0, 120)}`);
    return { id, url: `preview://${this.destination}/${encodeURIComponent(id)}` };
  }
  async retract(ref: RemoteRef): Promise<void> { this.store.event('info', `[preview] ${this.destination} delete: ${ref.id}`); }
  editable(): boolean { return this.destination !== 'bluesky' && this.destination !== 'x'; }
  async edit(ref: RemoteRef, part: { text: string }): Promise<RemoteRef> {
    this.store.event('info', `[preview] ${this.destination} edit: ${part.text.slice(0, 120)}`);
    return ref;
  }
}
