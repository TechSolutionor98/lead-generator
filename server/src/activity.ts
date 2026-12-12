import { nanoid } from 'nanoid';
import { activity, type ActivityDoc, type ActivityType } from './mongo.js';
import type { JobCounts, JobParams, Target } from './types.js';

/**
 * Activity history: every login, search run, export and import, per user.
 * Writes never throw — a history hiccup must not break the action itself.
 */

export interface Actor {
  email: string;
  name?: string | null;
}

/** Human label for a search target: "Москва, Москва (Russia)" etc. */
export function areaLabel(t: Target): string {
  if (t.city) return `${t.city}${t.region ? `, ${t.region}` : ''} (${t.country})`;
  if (t.region) return `${t.region} — whole region (${t.country})`;
  return `${t.country} — whole country`;
}

export async function logActivity(
  type: ActivityType,
  actor: Actor,
  fields: Partial<Omit<ActivityDoc, '_id' | 'type' | 'userEmail' | 'userName' | 'at'>> = {},
): Promise<void> {
  try {
    const col = await activity();
    await col.insertOne({
      _id: nanoid(14),
      type,
      userEmail: actor.email,
      userName: actor.name ?? null,
      at: new Date().toISOString(),
      ...fields,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[activity] could not record', type, (err as Error).message);
  }
}

/** Record that a user started a search run. */
export function logSearchStarted(actor: Actor, jobId: string, params: JobParams): Promise<void> {
  return logActivity('search', actor, {
    jobId,
    queries: params.queries,
    sources: params.sources,
    areas: params.targets.map(areaLabel),
    status: 'running',
    leadsFound: 0,
  });
}

/** Fill in a search entry's result once its run ends. */
export async function logSearchFinished(jobId: string, status: string, counts: JobCounts): Promise<void> {
  try {
    const col = await activity();
    await col.updateOne(
      { jobId, type: 'search' },
      {
        $set: {
          status,
          leadsFound: counts.total,
          leadsByArea: counts.byCity,
          leadsBySource: counts.bySource,
          finishedAt: new Date().toISOString(),
        },
      },
    );
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[activity] could not finish search', jobId, (err as Error).message);
  }
}
