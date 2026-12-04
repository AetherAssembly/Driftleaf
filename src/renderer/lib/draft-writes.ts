import { SerialQueue } from "../../shared/serial-queue";

interface Draft {
  write: () => Promise<void>;
  discardOnFailure: boolean;
}

export interface DraftOptions {
  // For a draft that is a full snapshot of state the backend can validate (the canvas): a
  // rejected snapshot can never succeed on retry, and keeping it would make every later
  // flush — opening a note, locking, closing — fail on it first. The caller resyncs instead.
  discardOnFailure?: boolean;
}

// Entries survive failures and component unmounts. An acknowledgement only
// removes the revision actually written, never a newer edit for the same key.
export class DraftWrites {
  private drafts = new Map<string, Draft>();
  private queue = new SerialQueue();

  set(key: string, write: () => Promise<void>, options: DraftOptions = {}): void {
    this.drafts.set(key, { write, discardOnFailure: options.discardOnFailure ?? false });
  }

  remove(key: string): void {
    this.drafts.delete(key);
  }

  flush(): Promise<void> {
    return this.queue.run(async () => {
      while (this.drafts.size) {
        const [key, draft] = this.drafts.entries().next().value!;
        try {
          await draft.write();
        } catch (error) {
          if (draft.discardOnFailure && this.drafts.get(key) === draft) this.drafts.delete(key);
          throw error;
        }
        if (this.drafts.get(key) === draft) this.drafts.delete(key);
      }
    });
  }
}

export const draftWrites = new DraftWrites();
