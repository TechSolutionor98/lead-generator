import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Filter } from 'mongodb';
import { activity, users, DbNotConfiguredError, type ActivityDoc } from '../mongo.js';
import { requireAdmin } from '../auth.js';

/**
 * Activity history. Admins see everyone's activity (and can filter by user);
 * regular users only ever see their own.
 */
export const activityRouter = Router();

function wrap(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response): void => {
    fn(req, res).catch((err: unknown) => {
      if (err instanceof DbNotConfiguredError) {
        if (!res.headersSent) res.status(503).json({ error: err.message });
        return;
      }
      // eslint-disable-next-line no-console
      console.error('[activity]', err);
      if (!res.headersSent) res.status(500).json({ error: (err as Error).message });
    });
  };
}

const listSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  type: z.enum(['login', 'search', 'export', 'import']).optional(),
  user: z.string().trim().toLowerCase().optional(),
  q: z.string().trim().optional(),
});

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** GET /api/activity — paginated history, newest first. */
activityRouter.get(
  '/activity',
  wrap(async (req, res) => {
    const parsed = listSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid query', details: parsed.error.flatten() });
      return;
    }
    const { page, pageSize, type, user, q } = parsed.data;
    const isAdmin = req.user!.role === 'admin';

    const filter: Filter<ActivityDoc> = {};
    // Non-admins are pinned to their own history whatever they ask for.
    if (!isAdmin) filter.userEmail = req.user!.email;
    else if (user) filter.userEmail = user;
    if (type) filter.type = type;
    if (q) {
      const re = new RegExp(escapeRe(q), 'i');
      filter.$or = [{ queries: re }, { areas: re }, { userEmail: re }, { userName: re }, { fileName: re }];
    }

    const col = await activity();
    const [total, items] = await Promise.all([
      col.countDocuments(filter),
      col
        .find(filter)
        .sort({ at: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
    ]);
    res.json({
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
      items: items.map(({ _id, ...rest }) => ({ id: _id, ...rest })),
    });
  }),
);

/**
 * GET /api/activity/summary — per-user totals (admin only): searches run,
 * leads found, exports, leads exported, last active.
 */
activityRouter.get(
  '/activity/summary',
  requireAdmin,
  wrap(async (_req, res) => {
    const col = await activity();
    const rows = await col
      .aggregate<{
        _id: string;
        name: string | null;
        searches: number;
        leadsFound: number;
        exports: number;
        leadsExported: number;
        logins: number;
        lastActive: string;
      }>([
        {
          $group: {
            _id: '$userEmail',
            name: { $last: '$userName' },
            searches: { $sum: { $cond: [{ $eq: ['$type', 'search'] }, 1, 0] } },
            leadsFound: { $sum: { $cond: [{ $eq: ['$type', 'search'] }, { $ifNull: ['$leadsFound', 0] }, 0] } },
            exports: { $sum: { $cond: [{ $eq: ['$type', 'export'] }, 1, 0] } },
            leadsExported: { $sum: { $cond: [{ $eq: ['$type', 'export'] }, { $ifNull: ['$count', 0] }, 0] } },
            logins: { $sum: { $cond: [{ $eq: ['$type', 'login'] }, 1, 0] } },
            lastActive: { $max: '$at' },
          },
        },
        { $sort: { lastActive: -1 } },
      ])
      .toArray();

    // Include accounts that have never done anything yet.
    const accounts = await (await users())
      .find({}, { projection: { email: 1, name: 1, role: 1, lastLoginAt: 1 } })
      .toArray();
    const byEmail = new Map(rows.map((r) => [r._id, r]));
    const summary = accounts
      .filter((a) => a.email)
      .map((a) => {
        const r = byEmail.get(a.email);
        return {
          email: a.email,
          name: a.name ?? r?.name ?? null,
          role: a.role ?? 'user',
          searches: r?.searches ?? 0,
          leadsFound: r?.leadsFound ?? 0,
          exports: r?.exports ?? 0,
          leadsExported: r?.leadsExported ?? 0,
          logins: r?.logins ?? 0,
          lastActive: r?.lastActive ?? a.lastLoginAt ?? null,
        };
      })
      .sort((a, b) => (b.lastActive ?? '').localeCompare(a.lastActive ?? ''));

    res.json({ users: summary });
  }),
);
