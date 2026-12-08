/**
 * Academy-wide settings. Defaults follow BRD §8 and are editable by the Super Admin (FR-K02, FR-K05).
 */
export const DEFAULT_CONFIG = {
  academyName: 'Cover Drive Cricket Academy',
  windowDays: 30, // rolling window for period scores (§8.4)
  formalWeight: 2, // formal assessments count double (§8.4)
  minSessionsForRanking: 8, // eligibility rule (§8.7)
  editLockHours: 48, // coach can edit an evaluation within this window (RBAC footnote *)
  attendanceLockHours: 24, // FR-L22
  rankingVisibility: 'own', // 'hidden' | 'own' | 'top10' | 'full' for Students/Parents (FR-K05)
  allowStudentUploads: false, // OQ01
  roleWeights: {
    default: { batting: 25, bowling: 25, fielding: 25, discipline: 25 },
    batsman: { batting: 45, bowling: 10, fielding: 25, discipline: 20 },
    bowler: { batting: 10, bowling: 45, fielding: 25, discipline: 20 },
    'all-rounder': { batting: 30, bowling: 30, fielding: 20, discipline: 20 },
    'wicket-keeper': { batting: 35, bowling: 5, fielding: 40, discipline: 20 },
  },
  disciplineWeights: { attendance: 40, punctuality: 20, attitude: 20, drills: 20 }, // §8.6
  needsAttention: { overallBelow: 50, declineAbove: 10, attendanceBelow: 60 }, // §8.7
  improvementThreshold: 5, // FR-I06: "significant improvement" in points

  // Attendance (Module L)
  lateGraceMinutes: 10, // FR-L14
  absenceAlert: { consecutive: 3, belowPct: 75 }, // FR-L26

  // Face recognition (Module L, Phase 2). Thresholds are cosine similarity of face embeddings.
  face: {
    enabled: true,
    autoMatch: 0.62, // at or above: mark present automatically (FR-L13)
    reviewMatch: 0.5, // between review and auto: coach confirms the suggested match
    minLiveness: 0.6, // FR-L11 – below this the capture is rejected as a possible photo/screen
    inactivityDeleteDays: 180, // templates deleted after this long without a session (§11.2 addition)
    kioskMinLiveness: 0.75, // unattended kiosks need a stricter liveness score (FR-L10)
    offlineMaxHours: 24, // scans captured offline are matched on reconnect only within this window (FR-L18)
    maxGroupFaces: 8, // FR-L09
  },

  // Coach rating calibration (§8.7 bias calibration). Points of the 0–100 scale.
  calibration: { windowDays: 60, flagPoints: 5, minEvaluations: 15 },
  editUnlockHours: 24, // approved edit requests unlock a locked evaluation for this long (§10.4)

  // Sign-in (FR-A02, §12). OTP codes go out by SMS; MFA uses an authenticator app.
  auth: { otpLogin: true, otpMinutes: 5, requireAdminMfa: false, socialLogin: true },

  // Parent ↔ coach messages (FR-G09). Messages matching these are held for an Admin to review.
  messaging: { enabled: true, holdContactDetails: true, blockedWords: ['idiot', 'stupid', 'useless', 'shut up'] },

  // Database backups (FR-K08, NFR-15: RPO ≤ 24 h). A backup is taken daily from this hour.
  backup: { hour: 2, keep: 14 },

  // Notification channels (FR-J02). In-app is always on.
  notifications: {
    email: true,
    sms: false,
    whatsapp: false,
    push: true,
    monthlyReportDay: 1, // day of month report cards are announced (§10.3)
    evaluationReminderHour: 20, // daily reminder to coaches with pending evaluations (FR-J04)
  },
};
