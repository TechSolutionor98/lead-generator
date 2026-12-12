import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { users } from '../mongo.js';
import { DbNotConfiguredError } from '../mongo.js';
import { requireAuth, signToken, verifyPassword } from '../auth.js';
import { logActivity } from '../activity.js';

export const authRouter = Router();

/** Same async wrapper used elsewhere: turn rejections into clean JSON. */
function wrap(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response): void => {
    fn(req, res).catch((err: unknown) => {
      if (err instanceof DbNotConfiguredError) {
        if (!res.headersSent) res.status(503).json({ error: err.message });
        return;
      }
      // eslint-disable-next-line no-console
      console.error('[auth]', err);
      if (!res.headersSent) res.status(500).json({ error: (err as Error).message });
    });
  };
}

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('enter a valid email'),
  password: z.string().min(1, 'password is required'),
});

/** POST /api/auth/login — exchange email + password for a JWT. No signup. */
authRouter.post(
  '/auth/login',
  wrap(async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'invalid input' });
      return;
    }
    const { email, password } = parsed.data;

    const col = await users();
    const user = await col.findOne({ _id: email });

    // Same message whether the email is unknown or the password is wrong, so
    // we don't leak which accounts exist.
    const ok = user ? await verifyPassword(password, user.passwordHash) : false;
    if (!user || !ok) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    await col.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date().toISOString() } });

    const role = user.role === 'admin' ? 'admin' : 'user';
    const token = signToken({ sub: user._id, email: user.email, name: user.name ?? null, role });
    await logActivity('login', { email: user.email, name: user.name });
    res.json({ token, user: { email: user.email, name: user.name ?? null, role } });
  }),
);

/** GET /api/auth/me — who am I (validates the token). */
authRouter.get('/auth/me', requireAuth, (req: Request, res: Response) => {
  const u = req.user!;
  res.json({ user: { email: u.email, name: u.name ?? null, role: u.role } });
});
