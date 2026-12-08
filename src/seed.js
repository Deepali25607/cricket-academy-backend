import crypto from 'node:crypto';
import { db, tx, nowIso } from './db.js';
import { getConfig, saveConfig } from './config.js';
import { hashPassword } from './auth.js';
import { disciplineScore } from './scoring/formulas.js';
import { today, addDays, ageGroupFor, previousMonth } from './util.js';
import { buildReportCard } from './reports/reportCard.js';

import { ensureBuiltinRoles, PERMISSIONS } from './permissions.js';

export const DEMO_PASSWORD = 'Cricket@123';
export const DEMO_KIOSK_TOKEN = 'ck_cover-drive.demo-central-gate';
// Demo mobile numbers for "sign in with a code" (FR-A02). Codes are shown on screen outside production.
export const DEMO_MOBILES = {
  'admin@academy.test': '9800000002',
  'manager@academy.test': '9800000003',
  'coach@academy.test': '9800000004',
  'parent@academy.test': '9800000005',
  'student@academy.test': '9800000006',
  'lakeside.manager@academy.test': '9800000007',
};

// Child tables first.
const WIPE_ORDER = ['message_reads', 'messages', 'message_threads', 'evaluation_reviews', 'otp_codes', 'edit_requests', 'video_annotations', 'kiosks', 'report_cards', 'notification_deliveries', 'announcements', 'face_scan_log', 'devices', 'face_templates', 'biometric_consents', 'leave_requests', 'job_runs', 'audit_log', 'notifications', 'videos', 'drill_assignments', 'evaluation_ratings', 'evaluations', 'attendance', 'sessions', 'parent_students', 'students', 'batch_coaches', 'coaches', 'batches', 'branches', 'template_params', 'templates', 'drills', 'tags', 'oauth_links', 'config', 'users', 'roles'];

/* Deterministic PRNG so the demo data is the same on every reseed. */
function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TEMPLATES = {
  batting: [
    ['Stance & grip', 1], ['Footwork', 1.5], ['Shot selection', 1.5], ['Timing', 1.5], ['Technique', 1],
    ['Playing pace / spin', 1], ['Running between wickets', 0.5], ['Temperament', 1],
  ],
  bowling: [
    ['Run-up & approach', 1], ['Action & alignment', 1.5], ['Line', 1.5], ['Length', 1.5], ['Accuracy', 1.5],
    ['Variations', 1], ['Follow-through', 0.5],
  ],
  fielding: [
    ['Catching', 1.5], ['Ground fielding', 1.5], ['Throwing accuracy', 1], ['Throwing power', 0.5],
    ['Agility', 1], ['Reflexes', 1], ['Anticipation', 1],
  ],
};

const RUBRIC = '1 – Not yet · 2 – Developing · 3 – Competent · 4 – Strong · 5 – Excellent';

const DRILLS = [
  ['Front-foot drive gates', 'batting', 'Drive through two cones placed 1 m apart; focus on head over the ball.', 'Easy'],
  ['Back-foot punch ladder', 'batting', 'Short-ball feeds; transfer weight back and across, play under the eyes.', 'Medium'],
  ['Shadow batting – 50 reps', 'batting', 'Mirror work on stance, trigger movement and straight bat.', 'Easy'],
  ['Spin footwork – charge & smother', 'batting', 'Step out to throw-downs from a spinner; reach the pitch of the ball.', 'Hard'],
  ['Target-zone bowling', 'bowling', 'Bowl 6 overs at a 1 m² mat on a good length; log hits.', 'Medium'],
  ['Run-up rhythm strides', 'bowling', 'Mark run-up, 10 reps at 70% pace focusing on a consistent gather.', 'Easy'],
  ['Yorker bucket', 'bowling', 'Aim at a shoe at the crease; 3 sets of 12.', 'Hard'],
  ['Wrist-position mirror', 'bowling', 'Seam-up release drill with a partner checking wrist behind the ball.', 'Easy'],
  ['High-catch ladder', 'fielding', 'Catches of increasing height from a bowling machine or coach.', 'Medium'],
  ['Attack-the-ball pick-ups', 'fielding', 'Sprint in, one-hand pick-up and underarm throw at one stump.', 'Medium'],
  ['Slip cordon reflex', 'fielding', 'Rapid nicks off a slip-catch cradle; 3 × 20.', 'Hard'],
  ['Relay throw challenge', 'fielding', 'Boundary-to-keeper relays timed in pairs.', 'Easy'],
];

const COMMENTS = {
  up: ['Big step forward today — keep it going.', 'Much sharper than last week.', 'Clear improvement; the drills are paying off.'],
  flat: ['Solid, consistent session.', 'Good effort; keep focusing on the basics.', 'Steady work. Small details next.'],
  down: ['Off day — let’s reset fundamentals next session.', 'Lost shape under pressure; revisit the drills.', 'Needs more focus between deliveries.'],
};

const ROLE_BASE = {
  batsman: { batting: 0.72, bowling: 0.4, fielding: 0.62 },
  bowler: { batting: 0.42, bowling: 0.72, fielding: 0.62 },
  'all-rounder': { batting: 0.64, bowling: 0.64, fielding: 0.64 },
  'wicket-keeper': { batting: 0.62, bowling: 0.3, fielding: 0.74 },
};

const BRANCHES = [
  { name: 'Central Ground', address: 'Main campus · nets, turf wicket and indoor hall' },
  { name: 'Lakeside Centre', address: 'Second ground · turf wicket and floodlit nets' },
];

const BATCHES = [
  { name: 'U-14 Titans', age_group: 'U-14', skill_level: 'Beginner', venue: 'Nets 1–2', days: [1, 3, 5], start: '16:00', end: '18:00', born: 2013, branch: 0 },
  { name: 'U-16 Strikers', age_group: 'U-16', skill_level: 'Intermediate', venue: 'Main Ground', days: [2, 4, 6], start: '16:30', end: '18:30', born: 2011, branch: 0 },
  { name: 'U-19 Elite', age_group: 'U-19', skill_level: 'Advanced', venue: 'Turf Wicket', days: [1, 3, 5], start: '06:30', end: '09:00', born: 2008, branch: 1 },
];

const COACHES = [
  { name: 'Rahul Verma', email: 'coach@academy.test', specialization: 'batting', cert: 'BCCI Level 2', exp: 11, batches: [0, 1] },
  { name: 'Imran Sheikh', email: 'imran.coach@academy.test', specialization: 'bowling', cert: 'BCCI Level 2', exp: 8, batches: [1, 2] },
  { name: 'Ananya Rao', email: 'ananya.coach@academy.test', specialization: 'fielding', cert: 'BCCI Level 1', exp: 5, batches: [0, 2] },
];

// [name, gender, role, hand, bowling style, batch index]
const STUDENTS = [
  ['Kavya Mehta', 'F', 'all-rounder', 'Right', 'Right-arm off-spin', 0],
  ['Aarav Nair', 'M', 'batsman', 'Right', '—', 0],
  ['Ishaan Kapoor', 'M', 'bowler', 'Left', 'Left-arm medium', 0],
  ['Riya Sharma', 'F', 'wicket-keeper', 'Right', '—', 0],
  ['Vihaan Gupta', 'M', 'batsman', 'Left', '—', 0],
  ['Diya Reddy', 'F', 'bowler', 'Right', 'Right-arm leg-spin', 0],
  ['Arjun Mehta', 'M', 'all-rounder', 'Right', 'Right-arm medium-fast', 1],
  ['Kabir Singh', 'M', 'batsman', 'Right', '—', 1],
  ['Ananya Iyer', 'F', 'bowler', 'Right', 'Right-arm fast', 1],
  ['Rohan Das', 'M', 'wicket-keeper', 'Right', '—', 1],
  ['Meera Joshi', 'F', 'batsman', 'Left', '—', 1],
  ['Aditya Kulkarni', 'M', 'bowler', 'Left', 'Left-arm orthodox', 1],
  ['Siddharth Rao', 'M', 'batsman', 'Right', '—', 2],
  ['Tanvi Patil', 'F', 'all-rounder', 'Right', 'Right-arm medium', 2],
  ['Yash Malhotra', 'M', 'bowler', 'Right', 'Right-arm fast', 2],
  ['Neha Bhat', 'F', 'wicket-keeper', 'Right', '—', 2],
  ['Krish Agarwal', 'M', 'all-rounder', 'Left', 'Left-arm wrist-spin', 2],
  ['Sanya Chopra', 'F', 'batsman', 'Right', '—', 2],
];

const DISCIPLINE_ROTATION = [['batting', 'fielding'], ['bowling', 'fielding'], ['batting', 'bowling']];

/** Evaluation checklists, tags and the drill library every academy starts with. */
export function seedLibrary() {
  // Templates & tags
  const paramIds = {};
  for (const [discipline, params] of Object.entries(TEMPLATES)) {
    const tid = db.prepare('INSERT INTO templates (discipline, name, rating_max) VALUES (?, ?, 5)').run(discipline, `${discipline[0].toUpperCase()}${discipline.slice(1)} – Standard`).lastInsertRowid;
    paramIds[discipline] = params.map(([name, weight], i) => ({
      id: Number(db.prepare('INSERT INTO template_params (template_id, name, weight, rubric, sort) VALUES (?,?,?,?,?)').run(tid, name, weight, RUBRIC, i).lastInsertRowid),
      name,
      weight,
    }));
    for (const [name] of params) {
      db.prepare('INSERT INTO tags (kind, label, discipline) VALUES (?,?,?)').run('strength', name, discipline);
      db.prepare('INSERT INTO tags (kind, label, discipline) VALUES (?,?,?)').run('weakness', name, discipline);
    }
  }
  for (const label of ['Great attitude', 'Coachable', 'Leads by example', 'Competitive'])
    db.prepare('INSERT INTO tags (kind, label) VALUES (?, ?)').run('strength', label);
  for (const label of ['Loses focus', 'Late to warm-up', 'Needs fitness work'])
    db.prepare('INSERT INTO tags (kind, label) VALUES (?, ?)').run('weakness', label);

  const drillIds = DRILLS.map(([name, discipline, description, difficulty]) => ({
    id: Number(db.prepare('INSERT INTO drills (name, discipline, description, difficulty) VALUES (?,?,?,?)').run(name, discipline, description, difficulty).lastInsertRowid),
    discipline,
  }));
  return { paramIds, drillIds };
}

/**
 * A new, empty academy: its name, the standard library, one branch and the first full Admin.
 * Runs inside the academy's database. Returns the Admin's id.
 */
export function seedAcademy({ academyName, admin, password }) {
  return tx(() => {
    saveConfig({ ...getConfig(), academyName });
    if (!db.prepare('SELECT 1 FROM templates').get()) seedLibrary();
    if (!db.prepare('SELECT 1 FROM branches').get()) db.prepare('INSERT INTO branches (name, address, created_at) VALUES (?,?,?)').run('Main ground', null, nowIso());
    ensureBuiltinRoles();
    return Number(
      db
        .prepare("INSERT INTO users (name, email, mobile, password_hash, role, created_at) VALUES (?,?,?,?,'admin',?)")
        .run(admin.name.trim(), admin.email.trim(), admin.mobile || null, hashPassword(password), nowIso()).lastInsertRowid
    );
  });
}

/** Wipe an academy database (demo reseeding only). */
export function wipeAcademy() {
  tx(() => {
    db.exec('UPDATE users SET branch_id = NULL, custom_role_id = NULL');
    for (const t of WIPE_ORDER) db.exec(`DELETE FROM ${t}`);
  });
}

/** A small demo academy: Admin, a coach, one batch and a handful of players. */
export function seedSmallAcademy({ academyName, adminName, adminEmail, coachName, coachEmail, batch, players }) {
  wipeAcademy();
  seedAcademy({ academyName, admin: { name: adminName, email: adminEmail }, password: DEMO_PASSWORD });
  tx(() => {
    const pw = hashPassword(DEMO_PASSWORD);
    const created = nowIso();
    const branchId = db.prepare('SELECT id FROM branches').get().id;
    const batchId = Number(
      db.prepare('INSERT INTO batches (name, age_group, skill_level, venue, schedule_days, start_time, end_time, branch_id) VALUES (?,?,?,?,?,?,?,?)')
        .run(batch, 'U-14', 'intermediate', 'Main ground', 'Mon, Wed, Fri', '16:30', '18:30', branchId).lastInsertRowid
    );
    const cu = Number(db.prepare("INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?,?,?,'coach',?)").run(coachName, coachEmail, pw, created).lastInsertRowid);
    const cid = Number(db.prepare('INSERT INTO coaches (user_id, specialization, experience_years) VALUES (?,?,?)').run(cu, 'batting', 6).lastInsertRowid);
    db.prepare('INSERT INTO batch_coaches (batch_id, coach_id) VALUES (?,?)').run(batchId, cid);
    const roles = ['batsman', 'bowler', 'all-rounder', 'wicket-keeper'];
    players.forEach((name, i) => {
      const slug = name.toLowerCase().replace(/[^a-z]+/g, '.');
      const uid = Number(db.prepare("INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?,?,?,'student',?)").run(name, `${slug}@${adminEmail.split('@')[1]}`, pw, created).lastInsertRowid);
      const dob = `${new Date().getFullYear() - 13}-0${(i % 9) + 1}-1${i % 9}`;
      db.prepare('INSERT INTO students (user_id, dob, age_group, playing_role, joining_date, batch_id) VALUES (?,?,?,?,?,?)').run(uid, dob, ageGroupFor(dob), roles[i % 4], today(), batchId);
    });
  });
}

export function seed() {
  const rand = mulberry32(20261207);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const now = today();
  const iso = (date, time = '18:00') => new Date(`${date}T${time}:00`).toISOString();

  tx(() => {
    db.exec('UPDATE users SET branch_id = NULL, custom_role_id = NULL'); // managers point at branches, which are wiped before users
    for (const t of WIPE_ORDER) db.exec(`DELETE FROM ${t}`);

    const pw = hashPassword(DEMO_PASSWORD);
    const created = iso(addDays(now, -120), '09:00');
    const addUser = (name, email, role, mobile = null) =>
      Number(db.prepare('INSERT INTO users (name, email, mobile, password_hash, role, created_at) VALUES (?,?,?,?,?,?)').run(name, email, mobile, pw, role, created).lastInsertRowid);

    addUser('Pooja Menon', 'admin@academy.test', 'admin');
    addUser('Nikhil Bhatia', 'manager@academy.test', 'manager');

    const { paramIds, drillIds } = seedLibrary();

    // Branches (FR-B07): two centres. U-19 Elite trains at the second ground.
    const branchIds = BRANCHES.map((b) =>
      Number(db.prepare('INSERT INTO branches (name, address, created_at) VALUES (?,?,?)').run(b.name, b.address, created).lastInsertRowid)
    );

    // Batches & coaches
    const batchIds = BATCHES.map((b, bi) =>
      Number(
        db.prepare('INSERT INTO batches (name, age_group, skill_level, venue, schedule_days, start_time, end_time, branch_id) VALUES (?,?,?,?,?,?,?,?)')
          .run(b.name, b.age_group, b.skill_level, b.venue, b.days.map((d) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]).join(', '), b.start, b.end, branchIds[b.branch]).lastInsertRowid
      )
    );
    const coaches = COACHES.map((c) => {
      const uid = addUser(c.name, c.email, 'coach', '98' + String(Math.floor(rand() * 1e8)).padStart(8, '0'));
      const id = Number(db.prepare('INSERT INTO coaches (user_id, specialization, certifications, experience_years) VALUES (?,?,?,?)').run(uid, c.specialization, c.cert, c.exp).lastInsertRowid);
      for (const bi of c.batches) db.prepare('INSERT INTO batch_coaches (batch_id, coach_id) VALUES (?, ?)').run(batchIds[bi], id);
      return { id, uid, batches: c.batches.map((bi) => batchIds[bi]), lenient: c.email.startsWith('imran') };
    });

    // Students & parents
    const parents = new Map();
    const students = STUDENTS.map(([name, gender, role, hand, style, bi], i) => {
      const first = name.split(' ')[0].toLowerCase();
      const email = name === 'Arjun Mehta' ? 'student@academy.test' : `${first}@academy.test`;
      const uid = addUser(name, email, 'student');
      const b = BATCHES[bi];
      const dob = `${b.born + (i % 2)}-${String(1 + ((i * 5) % 12)).padStart(2, '0')}-${String(3 + ((i * 7) % 24)).padStart(2, '0')}`;
      const sid = Number(
        db.prepare('INSERT INTO students (user_id, dob, age_group, gender, playing_role, batting_hand, bowling_style, joining_date, batch_id) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(uid, dob, b.age_group ?? ageGroupFor(dob), gender, role, hand, style === '—' ? null : style, addDays(now, -100 - i * 3), batchIds[bi]).lastInsertRowid
      );

      // The Mehta siblings share a parent, demonstrating child switching (FR-G07).
      const surname = name.split(' ').slice(1).join(' ');
      const parentKey = surname === 'Mehta' ? 'Mehta' : name;
      let parentId = parents.get(parentKey);
      if (!parentId) {
        const pname = surname === 'Mehta' ? 'Sunita Mehta' : `${['Rajesh', 'Priya', 'Anil', 'Kiran', 'Deepa', 'Manoj'][i % 6]} ${surname}`;
        const pemail = surname === 'Mehta' ? 'parent@academy.test' : `parent.${first}@academy.test`;
        parentId = addUser(pname, pemail, 'parent', '97' + String(Math.floor(rand() * 1e8)).padStart(8, '0'));
        parents.set(parentKey, parentId);
      }
      db.prepare('INSERT INTO parent_students (parent_user_id, student_id, relationship, consent_at) VALUES (?,?,?,?)').run(parentId, sid, surname === 'Mehta' ? 'Mother' : 'Parent', i === 17 ? null : created);

      // Hidden "true ability" profile for realistic data
      const base = ROLE_BASE[role];
      // Improvement per day over the 6-week history (≈ ±5–15 points), so trends look realistic.
      const trend = [0.0035, 0.0022, 0.001, 0, -0.0012, 0.0028][i % 6] + (name === 'Arjun Mehta' ? 0.001 : 0) - (name === 'Yash Malhotra' ? 0.006 : 0);
      const offsets = Object.fromEntries(
        Object.entries(paramIds).map(([d, ps]) => [d, ps.map(() => (rand() - 0.5) * 0.3)])
      );
      const reliability = name === 'Yash Malhotra' ? 0.55 : 0.78 + rand() * 0.2;
      const skill = { 0: -0.05, 1: 0, 2: 0.07 }[bi];
      return { id: sid, uid, parentId, name, role, batchId: batchIds[bi], base, trend, offsets, reliability, skill };
    });

    // Sessions: last 6 weeks + next 7 days
    const sessionIds = [];
    const startDay = addDays(now, -42);
    for (let k = 0; k <= 49; k++) {
      const date = addDays(startDay, k);
      const dow = new Date(`${date}T12:00:00`).getDay();
      BATCHES.forEach((b, bi) => {
        if (!b.days.includes(dow)) return;
        // Batch coaches take turns running sessions, so players are rated by more than one coach (§8.7).
        const batchCoaches = coaches.filter((c) => c.batches.includes(batchIds[bi]));
        const coach = batchCoaches[k % batchCoaches.length];
        const disciplines = DISCIPLINE_ROTATION[(k + bi) % 3];
        const id = Number(
          db.prepare('INSERT INTO sessions (batch_id, coach_id, date, start_time, end_time, venue, disciplines, created_at) VALUES (?,?,?,?,?,?,?,?)')
            .run(batchIds[bi], coach.id, date, b.start, b.end, b.venue, disciplines.join(','), iso(addDays(date, -3)))
            .lastInsertRowid
        );
        sessionIds.push({ id, date, batchId: batchIds[bi], disciplines, coach, k, start: b.start });
      });
    }

    const attIns = db.prepare("INSERT INTO attendance (session_id, student_id, status, method, reason, marked_by, marked_at) VALUES (?,?,?,'manual',?,?,?)");
    const evalIns = db.prepare(
      'INSERT INTO evaluations (session_id, student_id, coach_user_id, discipline, template_id, assessment_type, score, attitude, comments, strengths, weaknesses, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
    );
    const rIns = db.prepare('INSERT INTO evaluation_ratings (evaluation_id, param_id, rating) VALUES (?,?,?)');
    const tplId = Object.fromEntries(db.prepare('SELECT id, discipline FROM templates').all().map((t) => [t.discipline, t.id]));
    const lastScore = new Map();
    const recentSession = new Set();

    // The most recent past session for the demo coach's batches stays un-evaluated so "Pending" has work.
    for (const bid of coaches[0].batches) {
      const s = sessionIds.filter((x) => x.batchId === bid && x.date < now).at(-1);
      if (s) recentSession.add(s.id);
    }

    for (const s of sessionIds) {
      if (s.date >= now) continue;
      const roster = students.filter((st) => st.batchId === s.batchId);
      const formal = s.k % 14 === 13 || s.k % 14 === 12; // roughly fortnightly formal assessment
      for (const st of roster) {
        const roll = rand();
        let status = roll < st.reliability ? (rand() < 0.12 ? 'late' : 'present') : roll < st.reliability + 0.06 ? 'excused' : 'absent';
        attIns.run(s.id, st.id, status, status === 'excused' ? pick(['School exam', 'Unwell', 'Family function']) : null, s.coach.uid, iso(s.date, s.start));
        if (!['present', 'late'].includes(status) || recentSession.has(s.id)) continue;

        for (const d of s.disciplines) {
          // Imran is a generous marker (about +7 points), which the calibration view should flag.
          const level = st.base[d] + st.skill + st.trend * s.k + (s.coach.lenient ? 0.085 : 0);
          const params = paramIds[d];
          const ratings = params.map((p, pi) => Math.max(1, Math.min(5, Math.round((level + st.offsets[d][pi] + (rand() - 0.5) * 0.25) * 5))));
          const score = disciplineScore(ratings.map((r, pi) => ({ rating: r, max: 5, weight: params[pi].weight })));
          const prev = lastScore.get(`${st.id}:${d}`);
          lastScore.set(`${st.id}:${d}`, score);
          const mood = prev == null ? 'flat' : score - prev > 4 ? 'up' : score - prev < -4 ? 'down' : 'flat';
          const order = params.map((p, pi) => ({ name: p.name, v: ratings[pi] + st.offsets[d][pi] })).sort((a, b) => b.v - a.v);
          const strengths = rand() < 0.7 ? [order[0].name] : [];
          const weaknesses = rand() < 0.7 ? [order.at(-1).name] : [];
          if (rand() < 0.15) strengths.push('Great attitude');
          const attitude = Math.max(2, Math.min(5, Math.round(3.6 + st.trend * 150 + (rand() - 0.4))));
          const evalId = Number(
            evalIns.run(s.id, st.id, s.coach.uid, d, tplId[d], formal ? 'formal' : 'daily', score, attitude, rand() < 0.6 ? pick(COMMENTS[mood]) : null, JSON.stringify(strengths), JSON.stringify(weaknesses), iso(s.date, '19:00')).lastInsertRowid
          );
          ratings.forEach((r, pi) => rIns.run(evalId, params[pi].id, r));

          if (weaknesses.length && rand() < 0.18) {
            const drill = pick(drillIds.filter((x) => x.discipline === d));
            const done = rand() < st.reliability - 0.1;
            db.prepare('INSERT INTO drill_assignments (student_id, drill_id, assigned_by, due_date, status, created_at, completed_at) VALUES (?,?,?,?,?,?,?)').run(
              st.id, drill.id, s.coach.uid, addDays(s.date, 7), done && s.date < addDays(now, -3) ? 'completed' : 'assigned', iso(s.date, '19:05'), done ? iso(addDays(s.date, 3)) : null
            );
          }
        }
      }
    }

    const notif = db.prepare('INSERT INTO notifications (user_id, type, message, read, created_at) VALUES (?,?,?,?,?)');
    notif.run(coaches[0].uid, 'reminder', 'You have sessions waiting for evaluation.', 0, iso(now, '08:00'));

    // Biometric consent (FR-L02): most parents have opted in; one is pending, one withdrew, one never gave general consent.
    const consentIns = db.prepare(
      "INSERT INTO biometric_consents (student_id, parent_user_id, action, consent_version, verification, ip, created_at) VALUES (?,?,?,'bio-v1','parent_account',NULL,?)"
    );
    students.forEach((st, i) => {
      if (i === 4 || i === 17) return;
      consentIns.run(st.id, st.parentId, 'given', iso(addDays(now, -30 + (i % 7)), '20:15'));
      if (i === 10) consentIns.run(st.id, st.parentId, 'withdrawn', iso(addDays(now, -9), '21:40'));
    });

    // Leave requests (FR-L23): one waiting for the demo coach, one already approved.
    const byName = (n) => students.find((s) => s.name === n);
    const leaveIns = db.prepare(
      'INSERT INTO leave_requests (student_id, from_date, to_date, reason, requested_by, status, decided_by, decided_at, decision_note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
    );
    const kavya = byName('Kavya Mehta');
    leaveIns.run(kavya.id, addDays(now, 2), addDays(now, 4), 'Family wedding out of town', kavya.parentId, 'pending', null, null, null, iso(addDays(now, -1), '19:30'));
    const rohan = byName('Rohan Das');
    leaveIns.run(rohan.id, addDays(now, 1), addDays(now, 3), 'School board practical exams', rohan.parentId, 'approved', coaches[0].uid, iso(addDays(now, -1), '10:05'), 'All the best for the exams!', iso(addDays(now, -2), '18:10'));

    // An academy-wide announcement (FR-J03)
    const admin = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
    const everyone = db.prepare('SELECT id FROM users').all().map((r) => r.id);
    const sentAt = iso(addDays(now, -3), '11:00');
    db.prepare("INSERT INTO announcements (title, body, audience, recipients, sent_by, created_at) VALUES (?,?,'all',?,?,?)").run(
      'Inter-academy T20 trials',
      'Selection trials for the district inter-academy T20 squad are on Sunday at the Main Ground, 7 AM. U-16 and U-19 players with 8+ evaluated sessions are eligible. Bring whites and a water bottle.',
      everyone.length,
      admin,
      sentAt
    );
    for (const id of everyone) notif.run(id, 'announcement', '📣 Inter-academy T20 trials — Sunday 7 AM at the Main Ground. Eligible U-16/U-19 players, bring whites.', 0, sentAt);

    // Roles & permissions (FR-A06): built-ins at their defaults plus a "Front office" admin variant.
    ensureBuiltinRoles();
    const frontOffice = Number(
      db.prepare('INSERT INTO roles (name, base_role, builtin, description, permissions, created_at) VALUES (?,?,0,?,?,?)').run(
        'Front office',
        'admin',
        'Registrations, parents and announcements. No staff, batches, settings or locked-record changes.',
        JSON.stringify({
          granted: ['players.manage', 'announcements.send', 'messages.use', 'messages.moderate', 'leave.approve', 'dashboard.academy', 'reports.view', 'reports.export'],
          seen: PERMISSIONS.map((p) => p.key),
        }),
        created
      ).lastInsertRowid
    );
    db.prepare('INSERT INTO users (name, email, mobile, password_hash, role, custom_role_id, created_at) VALUES (?,?,?,?,?,?,?)').run(
      'Meera Pillai', 'frontoffice@academy.test', null, pw, 'admin', frontOffice, created
    );

    // Sign-in by mobile code, a Head Coach (FR-D10) and a Manager limited to one branch.
    for (const [email, mobile] of Object.entries(DEMO_MOBILES)) db.prepare('UPDATE users SET mobile = ? WHERE email = ?').run(mobile, email);
    db.prepare('UPDATE coaches SET is_head = 1 WHERE id = ?').run(coaches[0].id);
    db.prepare('INSERT INTO users (name, email, mobile, password_hash, role, branch_id, created_at) VALUES (?,?,?,?,?,?,?)').run(
      'Farah Khan', 'lakeside.manager@academy.test', DEMO_MOBILES['lakeside.manager@academy.test'], pw, 'manager', branchIds[1], created
    );

    // Parent ↔ coach conversations (FR-G09), including one message held for review.
    const sunita = db.prepare("SELECT id, name FROM users WHERE email = 'parent@academy.test'").get();
    const rahul = coaches[0];

    const thread = (studentName, parentId, subject, msgs, status = 'open') => {
      const st = byName(studentName);
      const first = msgs[0];
      const tid = Number(
        db.prepare('INSERT INTO message_threads (student_id, parent_user_id, subject, status, created_at, last_message_at) VALUES (?,?,?,?,?,?)')
          .run(st.id, parentId, subject, status, first.at, msgs[msgs.length - 1].at).lastInsertRowid
      );
      let lastId = 0;
      for (const m of msgs) {
        lastId = Number(
          db.prepare('INSERT INTO messages (thread_id, sender_id, body, status, flag_reason, created_at) VALUES (?,?,?,?,?,?)')
            .run(tid, m.from, m.body, m.status ?? 'visible', m.flag ?? null, m.at).lastInsertRowid
        );
      }
      return { tid, lastId };
    };
    const t1 = thread('Kavya Mehta', sunita.id, 'Extra bowling practice before trials?', [
      { from: sunita.id, at: iso(addDays(now, -2), '19:10'), body: 'Hi Coach, Kavya is keen on the T20 trials. Is there anything she should work on at home in the next two weeks?' },
      { from: rahul.uid, at: iso(addDays(now, -2), '21:05'), body: 'Hi Mrs Mehta! Her off-spin is coming along well. 15 minutes of the "Target cone bowling" drill each evening will help her line. I have added it to her drills.' },
      { from: sunita.id, at: iso(addDays(now, -1), '08:20'), body: 'Thank you, she started yesterday. Should she bowl with a full-size ball?' },
    ]);
    db.prepare('INSERT INTO message_reads (thread_id, user_id, last_read_id) VALUES (?,?,?)').run(t1.tid, sunita.id, t1.lastId);
    const t2 = thread('Arjun Mehta', sunita.id, 'Missed Saturday session', [
      { from: sunita.id, at: iso(addDays(now, -5), '17:40'), body: 'Arjun had a fever on Saturday so he could not come. He is fine now.' },
      { from: rahul.uid, at: iso(addDays(now, -5), '18:30'), body: 'Thanks for letting me know. Glad he is better. I have marked it as excused.' },
    ], 'closed');
    db.prepare('INSERT INTO message_reads (thread_id, user_id, last_read_id) VALUES (?,?,?)').run(t2.tid, sunita.id, t2.lastId);
    db.prepare('INSERT INTO message_reads (thread_id, user_id, last_read_id) VALUES (?,?,?)').run(t2.tid, rahul.uid, t2.lastId);
    const aarav = byName('Aarav Nair');
    thread('Aarav Nair', aarav.parentId, 'Private coaching', [
      { from: aarav.parentId, at: iso(addDays(now, -1), '20:15'), body: 'Coach, can we arrange private sessions on Sundays? Please call me on 98765 43210 to discuss fees.', status: 'held', flag: 'Contains a phone number' },
    ]);
    notif.run(admin, 'message', 'A message from a parent about Aarav is waiting for review (contains a phone number).', 0, iso(addDays(now, -1), '20:15'));
    notif.run(rahul.uid, 'message', 'New message from Sunita Mehta about Kavya: “Extra bowling practice before trials?”', 0, iso(addDays(now, -1), '08:20'));

    // A paired gate tablet at Central Ground (FR-L10). Demo pairing code: DEMO_KIOSK_TOKEN.
    db.prepare('INSERT INTO kiosks (label, branch_id, token_hash, created_by, created_at) VALUES (?,?,?,?,?)').run(
      'Central gate tablet', branchIds[0], crypto.createHash('sha256').update(DEMO_KIOSK_TOKEN).digest('hex'), admin, created
    );

    // The demo coach wants to fix a locked evaluation (§10.4).
    const locked = db
      .prepare(
        `SELECT e.id, e.discipline FROM evaluations e JOIN sessions s ON s.id = e.session_id
         WHERE e.coach_user_id = ? AND e.discipline = 'batting' AND s.date <= ? ORDER BY s.date DESC LIMIT 1`
      )
      .get(coaches[0].uid, addDays(now, -4));
    if (locked) {
      db.prepare('INSERT INTO edit_requests (evaluation_id, requested_by, reason, created_at) VALUES (?,?,?,?)').run(
        locked.id, coaches[0].uid, 'Rated Footwork 2 instead of 4 by mistake. Video from the session shows a clean front-foot stride.', iso(addDays(now, -1), '20:30')
      );
      notif.run(admin, 'edit_request', 'Rahul Verma asked to edit a locked batting evaluation.', 0, iso(addDays(now, -1), '20:30'));
    }
  });

  // Last month's report cards (FR-E09), recorded as already generated so the job doesn't re-send them.
  const { from, to, period } = previousMonth(today());
  const cardIns = db.prepare('INSERT INTO report_cards (student_id, period, from_date, to_date, overall, created_at) VALUES (?,?,?,?,?,?)');
  const notif = db.prepare('INSERT INTO notifications (user_id, type, message, read, created_at) VALUES (?,?,?,?,?)');
  const monthName = new Date(`${to}T12:00:00`).toLocaleString('en', { month: 'long', year: 'numeric' });
  const generated = new Date(`${addDays(to, 1)}T07:00:00`).toISOString();
  tx(() => {
    for (const s of db.prepare('SELECT st.id, st.user_id, u.name FROM students st JOIN users u ON u.id = st.user_id').all()) {
      const card = buildReportCard(s.id, from, to);
      if (!card.evaluations && !card.attendance.attended) continue;
      cardIns.run(s.id, period, from, to, card.scores.overall, generated);
      notif.run(s.user_id, 'report', `Your ${monthName} report card is ready.`, 1, generated);
      for (const p of db.prepare('SELECT parent_user_id AS id FROM parent_students WHERE student_id = ?').all(s.id))
        notif.run(p.id, 'report', `${s.name.split(' ')[0]}'s ${monthName} report card is ready.`, 0, generated);
    }
    db.prepare('INSERT INTO job_runs (job, run_key, ran_at) VALUES (?,?,?)').run('report_cards', period, generated);
  });
}
