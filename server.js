import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { requireAuth, academyGate, requirePlatformAdmin, assertAuthSecret } from './src/auth.js';
import { requireFeature } from './src/tenants.js';
import { pdb } from './src/platform/store.js';
import { ensureDefaultPlans, ensurePlatformAdmin, migrateLegacy } from './src/platform/bootstrap.js';
import { seedPlatformDemo } from './src/platform/demo.js';
import platformRoutes from './src/routes/platform.js';
import { HttpError } from './src/util.js';
import { DEMO_PASSWORD } from './src/seed.js';
import authRoutes from './src/routes/auth.js';
import studentRoutes from './src/routes/students.js';
import academyRoutes from './src/routes/academy.js';
import sessionRoutes from './src/routes/sessions.js';
import dashboardRoutes from './src/routes/dashboards.js';
import libraryRoutes from './src/routes/library.js';
import systemRoutes from './src/routes/system.js';
import { mediaRouter, videoRouter } from './src/routes/media.js';
import faceRoutes from './src/routes/face.js';
import leaveRoutes from './src/routes/leave.js';
import announcementRoutes from './src/routes/announcements.js';
import reportRoutes from './src/routes/reports.js';
import branchRoutes from './src/routes/branches.js';
import editRequestRoutes from './src/routes/editRequests.js';
import { kioskAdmin, kioskPublic } from './src/routes/kiosk.js';
import moderationRoutes from './src/routes/moderation.js';
import messageRoutes from './src/routes/messages.js';
import backupRoutes from './src/routes/backups.js';
import roleRoutes from './src/routes/roles.js';
import { startJobs } from './src/jobs.js';

const PORT = Number(process.env.PORT) || 5000;
const ORIGINS = (process.env.CORS_ORIGIN || 'http://localhost:5173,http://localhost:5174').split(',');

assertAuthSecret();

// First run of the multi-academy platform: upgrade an existing academy, or load the demo platform.
// The demo (published passwords) never loads in production unless explicitly asked for with SEED_DEMO=1.
const isProd = process.env.NODE_ENV === 'production';
if (!pdb.prepare('SELECT 1 FROM organizations').get() && !migrateLegacy()) {
  if (!isProd || process.env.SEED_DEMO === '1') {
    console.log('No academies yet – loading the demo platform…');
    if (isProd) console.warn('[demo] SEED_DEMO=1: demo accounts with the published password are live. Do not use this for real academies.');
    seedPlatformDemo();
  } else {
    console.log('No academies yet. Sign in as the platform owner (PLATFORM_ADMIN_EMAIL) to create the first one.');
  }
}
ensureDefaultPlans();
ensurePlatformAdmin();

const app = express();
app.disable('x-powered-by');
// Behind Render (and Vercel's rewrite) the client address arrives in X-Forwarded-For. Rate limits key on it,
// so trust exactly the number of proxy hops in front of the app (TRUST_PROXY, e.g. 2 for Vercel → Render).
if (process.env.TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);
app.use(cors({ origin: ORIGINS }));
app.use(express.json({ limit: '2mb' }));

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.use('/api/auth', authRoutes);
app.use('/media', mediaRouter);
app.use('/api/videos', videoRouter);
// Kiosk tablets authenticate with their own pairing token, not a user session (FR-L10).
app.use('/api/kiosk', kioskPublic);

// The software owner's console.
app.use('/api/platform', requireAuth, requirePlatformAdmin, platformRoutes);

// Everything below runs inside the signed-in user's academy.
app.use('/api', requireAuth, academyGate);
app.use('/api/students', studentRoutes);
app.use('/api/face', requireFeature('face'), faceRoutes);
app.use('/api/leave', leaveRoutes);
app.use('/api/announcements', announcementRoutes);
app.use('/api/branches', branchRoutes);
app.use('/api/kiosks', requireFeature('kiosk'), kioskAdmin);
app.use('/api/edit-requests', editRequestRoutes);
app.use('/api/moderation', requireFeature('moderation'), moderationRoutes);
app.use('/api/messages', requireFeature('messaging'), messageRoutes);
app.use('/api/backups', backupRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api', reportRoutes);
app.use('/api/sessions', sessionRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api', academyRoutes);
app.use('/api', libraryRoutes);
app.use('/api', systemRoutes);

app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

app.use((err, req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const tooBig = req.originalUrl.startsWith('/api/backups') ? 'Backup file is larger than 500 MB' : 'Video is larger than 200 MB';
    return res.status(status).json({ error: status === 413 ? tooBig : err.message });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  const status = err.status && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong' : err.message, ...(err.code && status < 500 ? { code: err.code } : {}) });
});

if (process.env.DISABLE_JOBS !== '1') startJobs();

app.listen(PORT, () => {
  console.log(`🏏 Cricket Academy API on http://localhost:${PORT}`);
  if (!isProd || process.env.SEED_DEMO === '1')
    console.log(`   Demo (password ${DEMO_PASSWORD}): platform owner superadmin@academy.test · academy logins student@ parent@ coach@ admin@ manager@ academy.test`);
});
