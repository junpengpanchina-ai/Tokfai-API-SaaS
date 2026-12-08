import { applyPoll, type VideoJob, type VideoLedgerEntry } from "./videoMachine.js";
import type { VideoPollResult } from "./videoGrsaiAdapter.js";

const nextPollAt = new Map<string, number>();

export function shouldPollVideoJob(job: VideoJob, now: Date): boolean {
  const due = nextPollAt.get(job.id) ?? 0;
  return now.getTime() >= due;
}

export function noteVideoPoll(jobId: string, now: Date, failed: boolean): void {
  const wait = failed ? 60_000 : 15_000;
  nextPollAt.set(jobId, now.getTime() + wait);
}

export async function reconcileVideoBatch(args: {
  jobs: VideoJob[];
  poll: (job: VideoJob) => Promise<VideoPollResult>;
  persist: (job: VideoJob, ledger: VideoLedgerEntry[]) => Promise<void>;
  now: Date;
  concurrency?: number;
}): Promise<{ scanned: number; updated: number; errors: number }> {
  const concurrency = Math.max(1, args.concurrency ?? 2);
  let updated = 0;
  let errors = 0;
  let cursor = 0;
  const jobs = args.jobs.filter((job) => job.upstream_job_id && shouldPollVideoJob(job, args.now));

  async function worker() {
    while (cursor < jobs.length) {
      const index = cursor;
      cursor += 1;
      const job = jobs[index];
      if (!job) continue;
      try {
        const poll = await args.poll(job);
        noteVideoPoll(job.id, args.now, false);
        const applied = applyPoll(job, poll, args.now);
        const changed = applied.ledger.length > 0 || applied.job.status !== job.status || applied.job.progress !== job.progress || applied.job.result_url !== job.result_url;
        if (!changed) continue;
        await args.persist(applied.job, applied.ledger);
        updated += 1;
      } catch {
        errors += 1;
        noteVideoPoll(job.id, args.now, true);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length || 1) }, () => worker()));
  return { scanned: jobs.length, updated, errors };
}
