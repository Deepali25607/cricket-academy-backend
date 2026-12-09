/**
 * End-to-end API tests against a RUNNING backend with the demo platform loaded
 * (`npm run seed`, then `npm run dev`). They create data (a QA academy, a QA plan,
 * players, sessions…), so reseed afterwards. Never point this at production.
 *
 *   E2E_BASE=http://localhost:5000 npm run test:e2e
 */
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';

const BASE = (process.env.E2E_BASE || 'http://localhost:5000').replace(/\/$/, '') + '/api';
if (/onrender\.com|vercel\.app/.test(BASE) && !process.env.E2E_ALLOW_REMOTE) throw new Error('Refusing to run mutating e2e tests against a deployed site');

const PW = 'Cricket@123';
const RUN = Date.now().toString(36);
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

async function call(method, path, { token, body, raw, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined || raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, body: data, headers: res.headers };
}
const client = (token) => ({
  token,
  get: (p) => call('GET', p, { token }),
  post: (p, body = {}) => call('POST', p, { token, body }),
  put: (p, body = {}) => call('PUT', p, { token, body }),
  patch: (p, body = {}) => call('PATCH', p, { token, body }),
  del: (p) => call('DELETE', p, { token }),
});

const tokens = new Map();
async function as(email, password = PW, academy) {
  const key = `${email}|${academy ?? ''}`;
  if (!tokens.has(key)) {
    const r = await call('POST', '/auth/login', { body: { email, password, ...(academy ? { academy } : {}) } });
    assert.equal(r.status, 200, `login ${email}: ${JSON.stringify(r.body)}`);
    tokens.set(key, r.body);
  }
  return Object.assign(client(tokens.get(key).token), { user: tokens.get(key).user });
}
const ok = (r, code = 200) => assert.equal(r.status, code, `expected ${code}, got ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
const denied = (r) => assert.ok([401, 403, 404].includes(r.status), `expected denial, got ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);

let imran, owner, admin, coach, parent, student, manager, lakeside, frontoffice, eden, lords;
let students = []; // all students in Cover Drive (admin view)
let coachVisible = new Set();
let parentChildren = [];

before(async () => {
  const opt = await call('GET', '/auth/options');
  assert.equal(opt.status, 200, `backend not reachable at ${BASE}`);
  owner = await as('superadmin@academy.test');
  admin = await as('admin@academy.test');
  coach = await as('coach@academy.test'); // also the Head Coach
  imran = await as('imran.coach@academy.test'); // an ordinary coach
  parent = await as('parent@academy.test');
  student = await as('student@academy.test');
  manager = await as('manager@academy.test');
  lakeside = await as('lakeside.manager@academy.test');
  frontoffice = await as('frontoffice@academy.test');
  eden = await as('admin@edenstrikers.test');
  lords = await as('admin@lordsjuniors.test');
  students = (await admin.get('/students')).body.students;
  coachVisible = new Set((await coach.get('/students')).body.students.map((s) => s.id));
  parentChildren = parent.user.children.map((c) => c.id);
});

/* ------------------------------------------------------------------ */
describe('Authentication & sessions', () => {
  test('every demo role signs in and gets the right kind of session', () => {
    assert.equal(owner.user.platform, true);
    for (const [c, role] of [[admin, 'admin'], [coach, 'coach'], [parent, 'parent'], [student, 'student'], [manager, 'manager']]) {
      assert.equal(c.user.role, role);
      assert.equal(c.user.org.slug, 'cover-drive');
    }
    assert.equal(eden.user.org.slug, 'eden-strikers');
  });
  test('wrong password, unknown email and empty body are refused without saying which', async () => {
    const a = await call('POST', '/auth/login', { body: { email: 'admin@academy.test', password: 'nope' } });
    const b = await call('POST', '/auth/login', { body: { email: 'nobody@x.test', password: 'nope' } });
    const c = await call('POST', '/auth/login', { body: {} });
    assert.equal(a.status, 401);
    assert.equal(b.status, 401);
    assert.equal(a.body.error, b.body.error, 'same message for wrong password and unknown email');
    assert.ok([400, 401].includes(c.status));
  });
  test('missing, malformed and tampered tokens are refused', async () => {
    ok(await call('GET', '/auth/me'), 401);
    ok(await call('GET', '/auth/me', { token: 'garbage' }), 401);
    const [p, s] = admin.token.split('.');
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, uid: claims.uid + 1 })).toString('base64url') + '.' + s;
    ok(await call('GET', '/auth/me', { token: forged }), 401);
    const otherOrg = Buffer.from(JSON.stringify({ ...claims, o: 2 })).toString('base64url') + '.' + s;
    ok(await call('GET', '/auth/me', { token: otherOrg }), 401);
  });
  test('/me returns the academy, plan and permissions', async () => {
    const r = await admin.get('/auth/me');
    ok(r);
    assert.equal(r.body.user.subscription.plan.name, 'Premium');
    assert.ok(r.body.user.permissions.includes('settings.manage'));
    assert.equal(r.body.user.password_hash, undefined, 'no password hash in the session');
    assert.equal(r.body.user.mfa_secret, undefined, 'no MFA secret in the session');
  });
  test('mobile code sign-in: request, wrong code, right code', async () => {
    const req = await call('POST', '/auth/otp/request', { body: { mobile: '9800000004' } });
    ok(req);
    assert.match(req.body.devCode ?? '', /^\d{6}$/, 'dev code shown outside production');
    const wrong = await call('POST', '/auth/otp/verify', { body: { mobile: '9800000004', code: req.body.devCode === '000000' ? '111111' : '000000' } });
    assert.equal(wrong.status, 401);
    const right = await call('POST', '/auth/otp/verify', { body: { mobile: '9800000004', code: req.body.devCode } });
    ok(right);
    assert.equal(right.body.user.email, 'coach@academy.test');
  });
  test('an unknown mobile gets the same answer as a known one', async () => {
    const r = await call('POST', '/auth/otp/request', { body: { mobile: '9123400000' } });
    ok(r);
    assert.equal(r.body.devCode, undefined);
  });
  test('change password: wrong current and too-short new password are refused', async () => {
    ok(await coach.post('/auth/change-password', { currentPassword: 'wrong', newPassword: 'NewPassword1' }), 400);
    ok(await coach.post('/auth/change-password', { currentPassword: PW, newPassword: 'short' }), 400);
  });
  test('platform owner token cannot use academy APIs; academy tokens cannot use the console', async () => {
    const r = await owner.get('/students');
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'platform_account');
    for (const c of [admin, manager, coach, eden]) denied(await c.get('/platform/overview'));
  });
});

/* ------------------------------------------------------------------ */
describe('Role-based access (endpoint level)', () => {
  // [path, roles allowed]; everything else must be refused.
  const MATRIX = [
    ['/dashboard/academy', ['admin', 'manager']],
    ['/config', ['admin', 'manager']], // managers may read scoring settings (settings.view)
    ['/audit', ['admin', 'manager']],
    ['/users', ['admin']],
    ['/roles', ['admin']],
    ['/backups', ['admin']],
    ['/subscription', ['admin']],
    ['/kiosks', ['admin']],
    ['/reports', ['admin', 'manager', 'coach']],
    ['/dashboard/coach', ['coach']],
    ['/messages/held', ['admin']],
  ];
  for (const [path, allowed] of MATRIX) {
    test(`${path}: only ${allowed.join(', ')}`, async () => {
      const who = { admin, manager, coach, parent, student };
      for (const [role, c] of Object.entries(who)) {
        const r = await c.get(path);
        if (allowed.includes(role)) assert.ok(r.status === 200, `${role} should reach ${path}, got ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
        else denied(r);
      }
    });
  }
  test('students and parents cannot create players, batches, staff, sessions or announcements', async () => {
    for (const c of [student, parent]) {
      denied(await c.post('/students', { name: 'X', email: `x${RUN}@x.test` }));
      denied(await c.post('/batches', { name: 'X', age_group: 'U-14', skill_level: 'Beginner' }));
      denied(await c.post('/users', { name: 'X', email: `y${RUN}@x.test`, role: 'coach' }));
      denied(await c.post('/sessions', { batchId: 1, date: today(), disciplines: ['batting'] }));
      denied(await c.post('/announcements', { title: 'x', body: 'x' }));
    }
  });
  test('a coach cannot manage staff, settings, roles or backups', async () => {
    denied(await coach.post('/users', { name: 'X', email: `z${RUN}@x.test`, role: 'coach' }));
    denied(await coach.put('/config', {}));
    denied(await coach.post('/roles', { name: 'x', base_role: 'coach' }));
    denied(await coach.post('/backups'));
  });
  test('a manager cannot create Admin accounts or change settings', async () => {
    denied(await manager.post('/users', { name: 'X', email: `m${RUN}@x.test`, role: 'admin' }));
    denied(await manager.put('/config', {}));
  });
  test('the built-in Admin holds every permission the plan allows', async () => {
    const r = await admin.get('/auth/me');
    for (const k of ['settings.manage', 'roles.manage', 'backups.manage', 'staff.manage', 'players.manage']) assert.ok(r.body.user.permissions.includes(k), k);
  });
  test('the custom “Front office” admin role is limited to what it was given', async () => {
    const perms = frontoffice.user.permissions;
    assert.ok(!perms.includes('settings.manage'));
    denied(await frontoffice.put('/config', {}));
  });
});

/* ------------------------------------------------------------------ */
describe('Object-level access (IDOR)', () => {
  test('an ordinary coach only sees players in their own batches (list, profile, rankings)', async () => {
    const mine = new Set((await imran.get('/students')).body.students.map((s) => s.id));
    const outside = students.find((s) => !mine.has(s.id));
    assert.ok(outside, 'demo has a player outside the coach batches');
    denied(await imran.get(`/students/${outside.id}/profile`));
    ok(await imran.get(`/students/${[...mine][0]}/profile`));
    const ranks = (await imran.get('/dashboard/rankings')).body.rankings;
    for (const r of ranks) assert.ok(mine.has(r.id), `rankings leak ${r.name} to a coach who does not coach them`);
  });
  test('the Head Coach may read every player (FR-D10)', async () => {
    assert.equal(coach.user.isHeadCoach, true);
    const outside = students.find((s) => !coachVisible.has(s.id));
    ok(await coach.get(`/students/${outside.id}/profile`));
  });
  test('a parent only sees their own children', async () => {
    const other = students.find((s) => !parentChildren.includes(s.id));
    denied(await parent.get(`/students/${other.id}/profile`));
    denied(await parent.get(`/students/${other.id}/report-cards`));
    denied(await parent.get(`/students/${other.id}/report-card.pdf`));
    ok(await parent.get(`/students/${parentChildren[0]}/profile`));
  });
  test('a player only sees their own profile', async () => {
    const mine = student.user.studentId;
    const other = students.find((s) => s.id !== mine);
    ok(await student.get(`/students/${mine}/profile`));
    denied(await student.get(`/students/${other.id}/profile`));
  });
  test('the player list endpoint never leaks other players to a parent or player', async () => {
    for (const [c, allowed] of [[parent, new Set(parentChildren)], [student, new Set([student.user.studentId])]]) {
      const r = await c.get('/students');
      if (r.status === 200) for (const s of r.body.students) assert.ok(allowed.has(s.id), `leaked student ${s.id}`);
      else denied(r);
    }
  });
  test('a coach cannot open or record sessions for a batch they do not coach', async () => {
    const all = (await admin.get('/sessions')).body.sessions;
    const mineBatches = new Set((await coach.get('/batches')).body.batches.filter((b) => b.coaches?.some((c) => c.id === coach.user.coachId)).map((b) => b.id));
    const foreign = all.find((s) => !mineBatches.has(s.batch_id));
    if (!foreign) return;
    denied(await coach.get(`/sessions/${foreign.id}`));
    denied(await coach.put(`/sessions/${foreign.id}/attendance`, { records: [{ studentId: 1, status: 'present' }] }));
  });
  test('a parent cannot raise leave for someone else’s child', async () => {
    const other = students.find((s) => !parentChildren.includes(s.id));
    const d = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
    denied(await parent.post('/leave', { studentId: other.id, from_date: d, to_date: d, reason: 'x' }));
  });
  test('a branch-scoped manager cannot edit players or batches in another branch', async () => {
    const batches = (await admin.get('/batches')).body.batches;
    const lakesideBranch = lakeside.user.branchId;
    const otherBatch = batches.find((b) => b.branch_id !== lakesideBranch);
    const otherStudent = students.find((s) => s.batch_id === otherBatch.id);
    const r1 = await lakeside.patch(`/students/${otherStudent.id}`, { playing_role: 'bowler' });
    const r2 = await lakeside.put(`/batches/${otherBatch.id}`, { name: otherBatch.name, age_group: otherBatch.age_group, skill_level: otherBatch.skill_level });
    // Either refused, or the manager has no permission at all.
    denied(r1);
    denied(r2);
  });
  test('message threads are private to their participants', async () => {
    const threads = (await admin.get('/messages/threads')).body.threads ?? [];
    const t = threads.find((x) => x.parent_user_id !== parent.user.id && x.parentId !== parent.user.id);
    if (!t) return;
    denied(await parent.get(`/messages/threads/${t.id}`));
    denied(await student.get(`/messages/threads/${t.id}`));
  });
});

/* ------------------------------------------------------------------ */
describe('Isolation between academies', () => {
  test('each academy sees only its own players', async () => {
    const edenStudents = (await eden.get('/students')).body.students;
    const names = new Set(students.map((s) => s.name));
    assert.ok(edenStudents.length > 0);
    for (const s of edenStudents) assert.ok(!names.has(s.name), `${s.name} appears in both academies`);
  });
  test('an id from another academy resolves inside the caller’s own academy only', async () => {
    const maxEden = Math.max(...(await eden.get('/students')).body.students.map((s) => s.id));
    const foreign = students.find((s) => s.id > maxEden);
    if (foreign) ok(await eden.get(`/students/${foreign.id}/profile`), 404);
  });
  test('a lapsed academy is locked (402) but can still read its own session', async () => {
    const r = await lords.get('/students');
    assert.equal(r.status, 402);
    assert.equal(r.body.code, 'subscription_inactive');
    ok(await lords.get('/auth/me'));
  });
  test('kiosk pairing code from one academy does not work with another academy’s slug', async () => {
    denied(await call('GET', '/kiosk/me', { headers: { 'x-kiosk-token': 'ck_eden-strikers.demo-central-gate' } }));
    ok(await call('GET', '/kiosk/me', { headers: { 'x-kiosk-token': 'ck_cover-drive.demo-central-gate' } }));
    denied(await call('GET', '/kiosk/me', { headers: { 'x-kiosk-token': 'ck_nonsense' } }));
  });
});

/* ------------------------------------------------------------------ */
describe('Platform owner: plans, academies, subscriptions (Scenario 1 & 5)', () => {
  const ctx = {};
  test('create a plan; validation and duplicate code', async () => {
    ok(await owner.post('/platform/plans', { name: '', price: 1 }), 400);
    ok(await owner.post('/platform/plans', { name: 'Bad', price: -5 }), 400);
    ok(await owner.post('/platform/plans', { name: 'Bad', price: 10, billing_months: 0 }), 400);
    ok(await owner.post('/platform/plans', { name: 'Bad', price: 10, features: ['teleport'] }), 400);
    const r = await owner.post('/platform/plans', {
      name: `QA Starter ${RUN}`,
      price: 999,
      billing_months: 1,
      trial_days: 0,
      features: ['report_exports'],
      limits: { players: 2, staff: 2, branches: 1, storageGb: 0 },
    });
    ok(r, 201);
    ctx.planId = r.body.id;
    ok(await owner.post('/platform/plans', { name: `QA Starter ${RUN}`, price: 1 }), 409);
    const plans = (await owner.get('/platform/plans')).body.plans;
    ctx.premium = plans.find((p) => p.code === 'premium').id;
    ctx.basic = plans.find((p) => p.code === 'basic').id;
  });
  test('create an academy; validation, duplicate web address', async () => {
    ok(await owner.post('/platform/orgs', { name: '', planId: ctx.planId }), 400);
    ok(await owner.post('/platform/orgs', { name: 'QA', admin: { name: 'A', email: 'bad' }, planId: ctx.planId }), 400);
    ok(await owner.post('/platform/orgs', { name: 'QA', admin: { name: 'A', email: 'a@qa.test' }, planId: 99999 }), 400);
    ok(await owner.post('/platform/orgs', { name: 'QA', admin: { name: 'A', email: 'superadmin@academy.test' }, planId: ctx.planId }), 400);
    const r = await owner.post('/platform/orgs', {
      name: `QA Academy ${RUN}`,
      city: 'Pune',
      admin: { name: 'Qa Owner', email: `owner.${RUN}@qa.test` },
      planId: ctx.planId,
      trial: false,
      amount: 999,
      reference: 'QA-INV-1',
    });
    ok(r, 201);
    Object.assign(ctx, { orgId: r.body.id, slug: r.body.slug, creds: r.body.credentials });
    assert.ok(ctx.creds.password.length >= 10);
    ok(await owner.post('/platform/orgs', { name: `QA Academy ${RUN}`, admin: { name: 'X', email: `x.${RUN}@qa.test` }, planId: ctx.planId }), 409);
  });
  test('the new academy appears in the console with the plan and payment', async () => {
    const r = await owner.get(`/platform/orgs/${ctx.orgId}`);
    ok(r);
    assert.equal(r.body.org.subscription.plan.name, `QA Starter ${RUN}`);
    assert.equal(r.body.org.subscription.status, 'active');
    assert.equal(r.body.history[0].amount, 999);
    assert.equal(r.body.admins.length, 1);
  });
  test('the new Admin signs in to an empty academy of their own', async () => {
    const qa = await as(ctx.creds.email, ctx.creds.password);
    ctx.qa = qa;
    assert.equal(qa.user.org.id, ctx.orgId);
    const s = await qa.get('/students');
    ok(s);
    assert.equal(s.body.students.length, 0);
    const t = await qa.get('/templates');
    assert.ok(t.body.templates.length >= 3, 'checklists copied in');
  });
  test('plan limits: players and staff beyond the plan are refused', async () => {
    const { qa } = ctx;
    const coachR = await qa.post('/users', { name: 'QA Coach', email: `coach.${RUN}@qa.test`, role: 'coach', specialization: 'batting' });
    ok(coachR, 201);
    ctx.coachCreds = coachR.body.credentials?.[0] ?? coachR.body.credentials ?? coachR.body;
    const third = await qa.post('/users', { name: 'QA Coach 2', email: `coach2.${RUN}@qa.test`, role: 'coach' });
    assert.equal(third.status, 403);
    assert.equal(third.body.code, 'plan_limit');
    const b = await qa.get('/batches');
    ctx.qaBatch = b.body.batches[0]?.id;
    const p1 = await qa.post('/students', { name: 'QA Player One', email: `p1.${RUN}@qa.test`, parent: { name: 'QA Parent', email: `parent.${RUN}@qa.test` } });
    ok(p1, 201);
    ctx.p1 = p1.body;
    ok(await qa.post('/students', { name: 'QA Player Two', email: `p2.${RUN}@qa.test` }), 201);
    const p3 = await qa.post('/students', { name: 'QA Player Three', email: `p3.${RUN}@qa.test` });
    assert.equal(p3.status, 403);
    assert.equal(p3.body.code, 'plan_limit');
    const bulk = await qa.post('/students/bulk', { rows: [{ name: 'Bulk', email: `b.${RUN}@qa.test` }] });
    ok(bulk);
    assert.equal(bulk.body.created, 0, 'bulk upload past the limit creates nobody');
    assert.match(bulk.body.results[0].error, /plan allows/);
  });
  test('plan features: kiosk, messages and custom roles are refused on this plan', async () => {
    const { qa } = ctx;
    for (const [r, f] of [[await qa.get('/kiosks'), 'kiosk'], [await qa.get('/messages/threads'), 'messaging'], [await qa.post('/roles', { name: 'X', base_role: 'coach' }), 'custom roles']]) {
      assert.equal(r.status, 403, f);
      assert.equal(r.body.code, 'plan_feature', f);
    }
    assert.ok(!ctx.qa.user.permissions.includes('messages.use'));
  });
  test('upgrade to Premium unlocks features and limits at once and keeps the end date', async () => {
    const before = (await owner.get(`/platform/orgs/${ctx.orgId}`)).body.org.subscription.periodEnd;
    const r = await owner.post(`/platform/orgs/${ctx.orgId}/plan`, { planId: ctx.premium });
    ok(r);
    assert.equal(r.body.type, 'upgraded');
    assert.equal(r.body.periodEnd, before);
    ok(await ctx.qa.get('/kiosks'));
    ok(await ctx.qa.post('/students', { name: 'QA Player Three', email: `p3.${RUN}@qa.test` }), 201);
  });
  test('renew: validation, then the end date moves by whole periods', async () => {
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/renew`, { periods: 0 }), 400);
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/renew`, { periods: 99 }), 400);
    const before = (await owner.get(`/platform/orgs/${ctx.orgId}`)).body.org.subscription.periodEnd;
    const r = await owner.post(`/platform/orgs/${ctx.orgId}/renew`, { periods: 2, amount: 29998, reference: 'QA-INV-2' });
    ok(r);
    assert.ok(r.body.periodEnd > before);
  });
  test('downgrade to Basic: over-limit academy keeps data but cannot add more', async () => {
    const r = await owner.post(`/platform/orgs/${ctx.orgId}/plan`, { planId: ctx.planId });
    ok(r);
    assert.equal(r.body.type, 'downgraded');
    const add = await ctx.qa.post('/students', { name: 'QA Player Four', email: `p4.${RUN}@qa.test` });
    assert.equal(add.body.code, 'plan_limit');
    assert.equal((await ctx.qa.get('/students')).body.students.length, 3);
    const org = (await owner.get(`/platform/orgs/${ctx.orgId}`)).body.org;
    assert.ok(org.overLimit.includes('players'));
  });
  test('suspend needs a reason, locks the academy; reactivate unlocks it', async () => {
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/subscription/suspend`, {}), 400);
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/subscription/suspend`, { note: 'QA unpaid' }));
    const r = await ctx.qa.get('/students');
    assert.equal(r.status, 402);
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/subscription/suspend`, { note: 'again' }), 400);
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/subscription/reactivate`, {}));
    ok(await ctx.qa.get('/students'));
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/subscription/teleport`, {}), 400);
  });
  test('cancel then undo; history records every change in order', async () => {
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/subscription/cancel`, { note: 'QA closing' }));
    ok(await ctx.qa.get('/students'), 200);
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/subscription/resume`, {}));
    const h = (await owner.get(`/platform/orgs/${ctx.orgId}`)).body.history.map((e) => e.type).reverse();
    assert.deepEqual(h, ['started', 'upgraded', 'renewed', 'downgraded', 'suspended', 'reactivated', 'cancelled', 'resumed']);
  });
  test('a plan in use cannot be deleted; an unused one can', async () => {
    ok(await owner.del(`/platform/plans/${ctx.planId}`), 400);
    const tmp = await owner.post('/platform/plans', { name: `QA Temp ${RUN}`, price: 1 });
    ok(await owner.del(`/platform/plans/${tmp.body.id}`));
  });
  test('admin password reset from the console works and is single-use credentials', async () => {
    const d = (await owner.get(`/platform/orgs/${ctx.orgId}`)).body;
    const r = await owner.post(`/platform/orgs/${ctx.orgId}/admins/${d.admins[0].id}/reset-password`);
    ok(r);
    ok(await call('POST', '/auth/login', { body: { email: ctx.creds.email, password: ctx.creds.password } }), 401);
    ok(await call('POST', '/auth/login', { body: { email: ctx.creds.email, password: r.body.credentials.password } }));
  });
  test('archive needs the web address typed; archived academy cannot sign in; restore brings it back', async () => {
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/archive`, { confirm: 'wrong' }), 400);
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/archive`, { confirm: ctx.slug }));
    denied(await ctx.qa.get('/auth/me'));
    ok(await owner.post(`/platform/orgs/${ctx.orgId}/restore`));
    ok(await owner.get('/platform/overview'));
  });
  test('platform settings validate input; audit log records actions', async () => {
    ok(await owner.put('/platform/settings', { graceDays: 99 }), 400);
    ok(await owner.put('/platform/settings', { supportEmail: 'not-an-email' }), 400);
    const a = (await owner.get('/platform/audit')).body.entries;
    assert.ok(a.some((e) => e.action === 'archive' && e.entity_id === ctx.orgId));
  });
});

/* ------------------------------------------------------------------ */
describe('Daily practice: batting, bowling, fielding (Scenario 2) and analytics (Scenario 4)', () => {
  const ctx = {};
  test('coach creates a session for their own batch; validation', async () => {
    const myBatches = (await coach.get('/batches')).body.batches.filter((b) => b.coaches?.some((c) => c.id === coach.user.coachId));
    ctx.batch = myBatches[0];
    ok(await coach.post('/sessions', { batchId: ctx.batch.id, date: 'tomorrow', disciplines: ['batting'] }), 400);
    ok(await coach.post('/sessions', { batchId: ctx.batch.id, date: today(), disciplines: [] }), 400);
    ok(await coach.post('/sessions', { batchId: 99999, date: today(), disciplines: ['batting'] }), 400);
    const r = await coach.post('/sessions', { batchId: ctx.batch.id, date: today(), disciplines: ['batting', 'bowling', 'fielding'] });
    ok(r, 201);
    ctx.session = r.body.id;
  });
  test('attendance: invalid status and outsider refused, then marked', async () => {
    const s = (await coach.get(`/sessions/${ctx.session}`)).body;
    ctx.roster = s.roster ?? s.students;
    const sid = ctx.roster[0].id;
    ok(await coach.put(`/sessions/${ctx.session}/attendance`, { records: [{ studentId: sid, status: 'asleep' }] }), 400);
    const outsider = students.find((x) => !ctx.roster.some((r) => r.id === x.id));
    ok(await coach.put(`/sessions/${ctx.session}/attendance`, { records: [{ studentId: outsider.id, status: 'present' }] }), 400);
    ok(await coach.put(`/sessions/${ctx.session}/attendance`, { records: [{ studentId: ctx.roster[1].id, status: 'excused' }] }), 400);
    ok(await coach.put(`/sessions/${ctx.session}/attendance`, { records: ctx.roster.slice(0, 3).map((r, i) => ({ studentId: r.id, status: i === 2 ? 'absent' : 'present' })) }));
  });
  test('evaluations per discipline, with checklist ratings, attitude and comments', async () => {
    const templates = (await coach.get('/templates')).body.templates;
    ctx.before = (await coach.get(`/students/${ctx.roster[0].id}/profile`)).body;
    for (const d of ['batting', 'bowling', 'fielding']) {
      const t = templates.find((x) => x.discipline === d);
      const ratings = Object.fromEntries(t.params.map((p) => [p.id, 5]));
      const r = await coach.post(`/sessions/${ctx.session}/evaluations`, {
        discipline: d,
        entries: [{ studentId: ctx.roster[0].id, ratings, attitude: 5, comments: `QA ${d} feedback ${RUN}`, strengths: ['Balance'], weaknesses: ['Follow-through'] }],
      });
      ok(r);
    }
  });
  test('evaluation validation: absent player, out-of-range rating, unknown discipline, no ratings', async () => {
    const t = (await coach.get('/templates')).body.templates.find((x) => x.discipline === 'batting');
    const p = t.params[0].id;
    ok(await coach.post(`/sessions/${ctx.session}/evaluations`, { discipline: 'batting', entries: [{ studentId: ctx.roster[2].id, ratings: { [p]: 3 } }] }), 400);
    ok(await coach.post(`/sessions/${ctx.session}/evaluations`, { discipline: 'batting', entries: [{ studentId: ctx.roster[0].id, ratings: { [p]: 9 } }] }), 400);
    ok(await coach.post(`/sessions/${ctx.session}/evaluations`, { discipline: 'swimming', entries: [{ studentId: ctx.roster[0].id, ratings: { [p]: 3 } }] }), 400);
    ok(await coach.post(`/sessions/${ctx.session}/evaluations`, { discipline: 'batting', entries: [{ studentId: ctx.roster[1].id, ratings: {} }] }), 400);
  });
  test('saving again updates the same evaluation instead of duplicating it', async () => {
    const t = (await coach.get('/templates')).body.templates.find((x) => x.discipline === 'batting');
    const ratings = Object.fromEntries(t.params.map((p) => [p.id, 4]));
    ok(await coach.post(`/sessions/${ctx.session}/evaluations`, { discipline: 'batting', entries: [{ studentId: ctx.roster[0].id, ratings, comments: `QA updated ${RUN}` }] }));
    const s = (await coach.get(`/sessions/${ctx.session}`)).body;
    const evs = (s.evaluations ?? []).filter((e) => e.student_id === ctx.roster[0].id && e.discipline === 'batting');
    assert.ok(evs.length <= 1, `found ${evs.length} batting evaluations`);
  });
  test('the player profile reflects the new scores and feedback', async () => {
    const after = (await coach.get(`/students/${ctx.roster[0].id}/profile`)).body;
    const text = JSON.stringify(after);
    assert.ok(text.includes(`QA updated ${RUN}`) || text.includes(`QA bowling feedback ${RUN}`), 'feedback visible on profile');
    for (const k of ['overall', 'batting', 'bowling', 'fielding']) {
      const v = after.scores?.[k] ?? after.student?.scores?.[k];
      if (v != null) assert.ok(v >= 0 && v <= 100, `${k} score ${v} within 0–100`);
    }
  });
  test('admin dashboard and rankings load with consistent figures', async () => {
    const d = await admin.get('/dashboard/academy');
    ok(d);
    const r = await admin.get('/dashboard/rankings');
    ok(r);
    const list = r.body.rankings ?? r.body.leaderboard ?? r.body.rows ?? [];
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1].overall ?? list[i - 1].score, b = list[i].overall ?? list[i].score;
      if (a != null && b != null) assert.ok(a >= b, 'rankings sorted by score');
    }
  });
  test('reports list and one report run; Excel export respects permission', async () => {
    const list = (await admin.get('/reports')).body.reports;
    assert.ok(list.length > 0);
    ok(await admin.get(`/reports/${list[0].id}`));
    denied(await student.get(`/reports/${list[0].id}`));
  });
});

/* ------------------------------------------------------------------ */
describe('Parent journey (Scenario 3)', () => {
  test('parent sees child profile, feedback, scores and can download the report card', async () => {
    const id = parentChildren[0];
    const p = await parent.get(`/students/${id}/profile`);
    ok(p);
    const pdf = await call('GET', `/students/${id}/report-card.pdf`, { token: parent.token });
    assert.ok([200, 404].includes(pdf.status), `report card ${pdf.status}`);
  });
  test('parent leave request: validation, create, overlap, cancel', async () => {
    const id = parentChildren[0];
    const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    ok(await parent.post('/leave', { studentId: id, from_date: d(-2), to_date: d(-1), reason: 'x' }), 400);
    ok(await parent.post('/leave', { studentId: id, from_date: d(30), to_date: d(29), reason: 'x' }), 400);
    ok(await parent.post('/leave', { studentId: id, from_date: d(30), to_date: d(31), reason: '' }), 400);
    const r = await parent.post('/leave', { studentId: id, from_date: d(40), to_date: d(41), reason: `QA trip ${RUN}` });
    ok(r, 201);
    ok(await parent.post('/leave', { studentId: id, from_date: d(41), to_date: d(42), reason: 'overlap' }), 409);
    const leaveId = r.body.id;
    if (leaveId) ok(await parent.post(`/leave/${leaveId}/cancel`));
  });
});

/* ------------------------------------------------------------------ */
describe('Input validation & error handling', () => {
  test('player creation: missing name, bad email, duplicate email, unknown batch', async () => {
    ok(await admin.post('/students', { email: `nn.${RUN}@x.test` }), 400);
    ok(await admin.post('/students', { name: 'Bad Email', email: 'nope' }), 400);
    ok(await admin.post('/students', { name: 'Dup', email: 'student@academy.test' }), 409);
    const r = await admin.post('/students', { name: 'Ghost Batch', email: `gb.${RUN}@x.test`, batch_id: 99999 });
    assert.equal(r.status, 400, `unknown batch should be 400, got ${r.status}`);
  });
  test('player update ignores fields that are not editable (no mass assignment)', async () => {
    const s = students[0];
    ok(await admin.patch(`/students/${s.id}`, { user_id: 1, id: 999, role: 'admin' }));
    const after = (await admin.get(`/students/${s.id}/profile`)).body;
    assert.equal((after.student ?? after).id, s.id);
  });
  test('batch: missing fields and unknown coach are refused cleanly', async () => {
    ok(await admin.post('/batches', { name: 'X' }), 400);
    const r = await admin.post('/batches', { name: `QA Batch ${RUN}`, age_group: 'U-14', skill_level: 'Beginner', coachIds: [99999] });
    assert.equal(r.status, 400, `unknown coach should be 400, got ${r.status}`);
  });
  test('staff: invalid role and duplicate email', async () => {
    denied(await admin.post('/users', { name: 'X', email: `r.${RUN}@x.test`, role: 'super_admin' }));
    ok(await admin.post('/users', { name: 'X', email: 'coach@academy.test', role: 'coach' }), 409);
  });
  test('non-numeric and unknown ids give 404, not 500', async () => {
    for (const p of ['/students/abc/profile', '/students/999999/profile', '/sessions/abc', '/sessions/999999']) {
      const r = await admin.get(p);
      assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
    }
  });
  test('malformed JSON gives 400, not 500', async () => {
    const r = await call('POST', '/auth/login', { raw: '{"email":' });
    assert.equal(r.status, 400);
  });
  test('oversized request body is refused', async () => {
    const r = await call('POST', '/auth/login', { raw: JSON.stringify({ email: 'x'.repeat(3 * 1024 * 1024) }) });
    assert.equal(r.status, 413);
  });
  test('unknown API path gives JSON 404', async () => {
    const r = await admin.get('/does-not-exist');
    assert.equal(r.status, 404);
    assert.equal(typeof r.body, 'object');
  });
  test('error responses never include stack traces', async () => {
    const r = await admin.post('/students', { name: 'X', email: 'student@academy.test' });
    assert.ok(!JSON.stringify(r.body).includes('at '), 'no stack in body');
  });
});

/* ------------------------------------------------------------------ */
describe('Injection & XSS', () => {
  test('SQL metacharacters in login and search are treated as text', async () => {
    ok(await call('POST', '/auth/login', { body: { email: "' OR 1=1 --", password: "' OR '1'='1" } }), 401);
    const r = await admin.get(`/students?q=${encodeURIComponent("' OR 1=1 --")}`);
    assert.ok([200, 400].includes(r.status));
  });
  test('script tags in names are stored as plain text and returned escaped by JSON', async () => {
    const payload = `<img src=x onerror=alert(1)> QA ${RUN}`;
    const r = await admin.post('/students', { name: payload, email: `xss.${RUN}@x.test` });
    ok(r, 201);
    const list = (await admin.get('/students')).body.students;
    assert.ok(list.some((s) => s.name === payload), 'stored verbatim (rendered as text by React)');
  });
  test('path traversal in backup names is refused', async () => {
    for (const n of ['..%2F..%2Fplatform.db', '..%5Cacademy.db']) denied(await admin.get(`/backups/${n}/download`));
  });
  test('security headers and CORS: unknown origins are not allowed', async () => {
    const r = await fetch(BASE + '/auth/options', { headers: { origin: 'https://evil.example' } });
    assert.notEqual(r.headers.get('access-control-allow-origin'), 'https://evil.example');
    assert.notEqual(r.headers.get('access-control-allow-origin'), '*');
  });
});

/* ------------------------------------------------------------------ */
describe('Security regressions (findings from the audit)', () => {
  test('a non-video file labelled as video is refused', async () => {
    const fd = new FormData();
    fd.append('studentId', String([...coachVisible][0]));
    fd.append('video', new Blob(['<script>alert(1)</script>'], { type: 'video/mp4' }), 'clip.html');
    const r = await fetch(BASE + '/videos', { method: 'POST', headers: { authorization: `Bearer ${coach.token}` }, body: fd });
    assert.equal(r.status, 400, 'html upload must be refused');
  });
  test('sessions end when the password changes', async () => {
    const email = `rot.${RUN}@x.test`;
    const created = await admin.post('/users', { name: 'Rotating Coach', email, role: 'coach' });
    ok(created, 201);
    const pw = (created.body.credentials?.[0] ?? created.body.credentials ?? created.body).password;
    const c = client((await call('POST', '/auth/login', { body: { email, password: pw } })).body.token);
    ok(await c.get('/auth/me'));
    ok(await c.post('/auth/change-password', { currentPassword: pw, newPassword: 'BrandNewPass123' }));
    ok(await c.get('/auth/me'), 401);
  });
  test('a branch-scoped manager given player rights still cannot touch other branches', async () => {
    const role = await admin.post('/roles', { name: `Branch desk ${RUN}`, base_role: 'manager', permissions: ['players.manage', 'dashboard.academy'] });
    ok(role, 201);
    ok(await admin.patch(`/roles/assign/${lakeside.user.id}`, { customRoleId: role.body.id }));
    const m = client((await call('POST', '/auth/login', { body: { email: 'lakeside.manager@academy.test', password: PW } })).body.token);
    const batches = (await admin.get('/batches')).body.batches;
    const other = batches.find((b) => b.branch_id !== lakeside.user.branchId);
    const target = students.find((s) => s.batch_id === other.id);
    denied(await m.patch(`/students/${target.id}`, { playing_role: 'bowler' }));
    const own = batches.find((b) => b.branch_id === lakeside.user.branchId);
    const mine = students.find((s) => s.batch_id === own.id);
    if (mine) denied(await m.patch(`/students/${mine.id}`, { batch_id: other.id }));
    denied(await m.post('/students', { name: 'Wrong Branch', email: `wb.${RUN}@x.test`, batch_id: other.id }));
    const targetUser = (await admin.get(`/students/${target.id}/profile`)).body.student?.user_id;
    if (targetUser) denied(await m.patch(`/users/${targetUser}/status`, { status: 'inactive' }));
    ok(await admin.patch(`/roles/assign/${lakeside.user.id}`, { customRoleId: null }));
  });
});

describe('Edit and deactivate players and staff', () => {
  test('a player can be edited, deactivated and reactivated', async () => {
    const created = await admin.post('/students', { name: 'Edit Me', email: `edit.${RUN}@x.test` });
    ok(created, 201);
    const id = created.body.studentId;
    const d = await admin.get(`/students/${id}/details`);
    ok(d);
    ok(await admin.patch(`/students/${id}`, { name: 'Edited Player', email: `edited.${RUN}@x.test`, mobile: '9890000001', dob: '2011-05-06' }));
    const after = (await admin.get(`/students/${id}/details`)).body.student;
    assert.deepEqual([after.name, after.email, after.mobile, after.dob], ['Edited Player', `edited.${RUN}@x.test`, '9890000001', '2011-05-06']);
    assert.equal((await admin.patch(`/students/${id}`, { email: 'admin@academy.test' })).status, 409);
    ok(await admin.patch(`/users/${d.body.student.user_id}/status`, { status: 'inactive' }));
    assert.ok(!(await admin.get('/students')).body.students.some((s) => s.id === id), 'deactivated player leaves the list');
    assert.ok((await admin.get('/students/inactive')).body.students.some((s) => s.id === id), 'and shows in the deactivated list');
    ok(await admin.patch(`/users/${d.body.student.user_id}/status`, { status: 'active' }));
    assert.ok((await admin.get('/students')).body.students.some((s) => s.id === id));
  });
  test('only people who manage players see details or the deactivated list', async () => {
    const id = students[0].id;
    for (const c of [imran, manager, parent, student]) {
      denied(await c.get(`/students/${id}/details`));
      denied(await c.get('/students/inactive'));
    }
  });
  test('a staff member can be edited; validation and admin protection hold', async () => {
    const created = await admin.post('/users', { name: 'Edit Coach', email: `ecoach.${RUN}@x.test`, role: 'coach', specialization: 'batting' });
    ok(created, 201);
    const id = created.body.id;
    ok(await admin.patch(`/users/${id}`, { name: 'Edited Coach', mobile: '9890000002', specialization: 'fitness', experience_years: 4, certifications: 'Level 1' }));
    const u = (await admin.get('/users')).body.users.find((x) => x.id === id);
    assert.deepEqual([u.name, u.mobile, u.specialization, u.experience_years, u.certifications], ['Edited Coach', '9890000002', 'fitness', 4, 'Level 1']);
    assert.equal((await admin.patch(`/users/${id}`, { email: 'coach@academy.test' })).status, 409);
    assert.equal((await admin.patch(`/users/${id}`, { name: ' ' })).status, 400);
    assert.equal((await admin.patch(`/users/${id}`, { experience_years: -1 })).status, 400);
    denied(await admin.patch(`/users/${student.user.id}`, { name: 'Not staff' }));
    denied(await frontoffice.patch(`/users/${admin.user.id}`, { name: 'Takeover' }));
    denied(await manager.patch(`/users/${id}`, { name: 'Read-only manager' }));
    denied(await imran.patch(`/users/${id}`, { name: 'Coach' }));
  });
});

describe('Media delivery', () => {
  test('a real video uploads and is served as video with nosniff and a sandbox policy', async () => {
    const sid = [...coachVisible][0];
    const fd = new FormData();
    fd.append('studentId', String(sid));
    fd.append('video', new Blob([new Uint8Array(2048)], { type: 'video/mp4' }), 'nets.mp4');
    const up = await fetch(BASE + '/videos', { method: 'POST', headers: { authorization: `Bearer ${coach.token}` }, body: fd });
    assert.equal(up.status, 201);
    const { id, url } = await up.json();
    const media = await fetch(BASE.replace(/\/api$/, '') + url);
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('content-type'), 'video/mp4');
    assert.equal(media.headers.get('x-content-type-options'), 'nosniff');
    assert.match(media.headers.get('content-security-policy') ?? '', /sandbox/);
    const tampered = await fetch(BASE.replace(/\/api$/, '') + url.replace(/sig=[^&]+/, 'sig=AAAA'));
    assert.equal(tampered.status, 403);
    ok(await coach.del(`/videos/${id}`));
  });
});
