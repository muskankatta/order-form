/**
 * Unsigned OF alerts — runs weekly via GitHub Actions (.github/workflows/unsigned-alerts.yml).
 *
 * Every Thursday 12:00 PM IST, posts ONE message per team channel (India, Global, RJW)
 * listing all Order Forms that are Finance-approved but not yet signed, with the number
 * of days since approval and a tag for the Sales Rep.
 * If a team has nothing pending, an "all signed" note is posted instead.
 *
 * Reads Firestore with the same client config the app uses — only the existing repo
 * secrets are needed. Set DRY_RUN=true to print the messages without posting to Slack.
 */
import { initializeApp } from 'firebase/app';
import { getFirestore, collection, getDocs } from 'firebase/firestore';

// ── Slack ID lookup ────────────────────────────────────────────────────────
// Older OFs don't have slack_id saved on them, so fall back to the platform's own
// user lists (src/constants/users.js) and the SLACK_IDS map in src/utils/slack.js,
// matching by email first, then by name. If nothing matches, the plain name is used.
import { readFileSync } from 'node:fs';
import { SALES_REPS, REVOPS_USERS, FINANCE_USERS, REVENUE_ARCHITECTS } from '../src/constants/users.js';

const SLACK_BY_EMAIL = new Map();
const SLACK_BY_NAME  = new Map();
for (const u of [...SALES_REPS, ...REVOPS_USERS, ...FINANCE_USERS, ...REVENUE_ARCHITECTS]) {
  if (!u.slack) continue;
  if (u.email) SLACK_BY_EMAIL.set(String(u.email).toLowerCase(), u.slack);
  if (u.name && u.name !== 'NA') SLACK_BY_NAME.set(String(u.name).trim().toLowerCase(), u.slack);
}
try {
  const src = readFileSync(new URL('../src/utils/slack.js', import.meta.url), 'utf8');
  for (const m of src.matchAll(/'([^'\s]+@[^'\s]+)'\s*:\s*'(U[0-9A-Z]+)'/g)) {
    if (!SLACK_BY_EMAIL.has(m[1].toLowerCase())) SLACK_BY_EMAIL.set(m[1].toLowerCase(), m[2]);
  }
} catch (e) { console.warn('Could not read slack.js SLACK_IDS:', e?.message || e); }

function repSlackId(f) {
  if (f.slack_id) return f.slack_id;
  const byEmail = f.sales_rep_email && SLACK_BY_EMAIL.get(String(f.sales_rep_email).toLowerCase());
  if (byEmail) return byEmail;
  return (f.sales_rep_name && SLACK_BY_NAME.get(String(f.sales_rep_name).trim().toLowerCase())) || null;
}

const firebaseConfig = {
  apiKey:            process.env.VITE_FIREBASE_API_KEY,
  authDomain:        process.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId:         process.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket:     process.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId:             process.env.VITE_FIREBASE_APP_ID,
};
const BOLTIC_URL = process.env.VITE_BOLTIC_SLACK_URL;
const DRY_RUN    = String(process.env.DRY_RUN || '').toLowerCase() === 'true';

// Keep in sync with src/utils/slack.js (team channels)
const CHANNELS = {
  India:  'C0978TZNGM8',
  Global: 'C09CMHKF231',
  RJW:    'C0B18PJMKJP',
};

const DAY_MS = 86400000;

// Today's date in IST (runner clock is UTC)
function todayIST() {
  const ist = new Date(Date.now() + 5.5 * 3600000);
  return Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate());
}

// Approval timestamp → calendar date in IST
function dateIST(value) {
  if (!value) return null;
  const d = value?.toDate ? value.toDate() : new Date(value);
  if (isNaN(d.getTime())) return null;
  const ist = new Date(d.getTime() + 5.5 * 3600000);
  return Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate());
}

function daysSinceApproval(f) {
  const approved = dateIST(f.approved_at);
  if (approved === null) return null;
  return Math.max(0, Math.round((todayIST() - approved) / DAY_MS));
}

// Several Firestore documents can share one OF number (revisions / re-saves). Keep
// ONE per OF number — the furthest-along status, then the newest — exactly like the
// Dashboard does, so an OF that was later voided/churned/signed isn't listed as unsigned.
const RANK = { churn:9, void:9, dropped:9, completed:6, signed:5, approved:4,
               revops_approved:3, submitted:2, draft:1, revops_rejected:1 };
// Normalise OF numbers before comparing, so copies saved with stray spaces, different
// dash characters or different letter case ("OF-FY-0432 ", "OF‑FY‑0432", "of-fy-0432")
// are still recognised as the same OF.
function ofKey(n) {
  return String(n || '')
    .normalize('NFKC')
    .replace(/[\u2010-\u2015\u2212]/g, '-')   // all dash variants → "-"
    .replace(/\s+/g, '')                       // all spaces, incl. non-breaking
    .toUpperCase();
}
function dedupeByOFNumber(forms) {
  const seen = new Map(); const noNum = [];
  for (const f of forms) {
    const key = ofKey(f.of_number);
    if (!key) { noNum.push(f); continue; }
    const ex = seen.get(key);
    if (!ex) { seen.set(key, f); continue; }
    if (ex.of_number !== f.of_number) {
      console.log(`Merged copies of ${key}: ${JSON.stringify(ex.of_number)} and ${JSON.stringify(f.of_number)}`);
    }
    const rf = RANK[f.status] || 0, re = RANK[ex.status] || 0;
    if (rf > re || (rf === re && String(f.created_at || '') > String(ex.created_at || ''))) seen.set(key, f);
  }
  return [...seen.values(), ...noNum];
}

function isUnsigned(f) {
  return f.status === 'approved' && !f.signed_date && !f.is_void && !f.is_churn && !f.is_dropped;
}

function buildMessage(list) {
  if (!list.length) {
    return '✅ All approved Order Forms are signed as on today. Nothing pending this week!';
  }
  let text = 'The following Order Forms are unsigned as on today. Kindly provide an update of the same:\n';
  list.forEach((f, i) => {
    const days = daysSinceApproval(f);
    const daysTxt = days === null ? 'approval date not recorded' : `${days} day${days === 1 ? '' : 's'}`;
    const sid = repSlackId(f);
    const tag = sid ? `<@${sid}>` : (f.sales_rep_name || '—');
    text += `${i + 1}. ${ofKey(f.of_number) || '(no OF#)'} - ${String(f.customer_name || '—').trim()} - ${daysTxt} - ${tag}\n`;
  });
  return text.trimEnd();
}

async function post(channel, text) {
  if (DRY_RUN) {
    console.log(`\n── [DRY RUN] would post to ${channel} ──\n${text}\n`);
    return true;
  }
  try {
    const res = await fetch(BOLTIC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, text }),
    });
    return res.ok;
  } catch (e) {
    console.warn('Slack post error:', e?.message || e);
    return false;
  }
}

async function main() {
  if (!BOLTIC_URL && !DRY_RUN) { console.error('VITE_BOLTIC_SLACK_URL missing'); process.exit(1); }
  if (!firebaseConfig.projectId) { console.error('Firebase config missing'); process.exit(1); }

  const db   = getFirestore(initializeApp(firebaseConfig));
  const snap = await getDocs(collection(db, 'order_forms'));
  const forms = dedupeByOFNumber(snap.docs.map(d => ({ id: d.id, ...d.data() })));

  // Group unsigned OFs by team; unknown teams fall back to India (same as the app)
  const byTeam = { India: [], Global: [], RJW: [] };
  for (const f of forms) {
    if (!isUnsigned(f)) continue;
    const team = CHANNELS[f.sales_team] ? f.sales_team : 'India';
    byTeam[team].push(f);
  }

  let failed = 0;
  for (const team of Object.keys(CHANNELS)) {
    const list = byTeam[team].sort((a, b) =>
      String(a.of_number || '').localeCompare(String(b.of_number || ''), undefined, { numeric: true }));
    const ok = await post(CHANNELS[team], buildMessage(list));
    console.log(`${ok ? '✓' : '✗'} ${team}: ${list.length} unsigned OF(s)`);
    if (!ok) failed++;
  }

  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
