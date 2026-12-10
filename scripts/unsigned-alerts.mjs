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

function isUnsigned(f) {
  return f.status === 'approved' && !f.signed_date && !f.is_void;
}

function buildMessage(list) {
  if (!list.length) {
    return '✅ All approved Order Forms are signed as on today. Nothing pending this week!';
  }
  let text = 'The following Order Forms are unsigned as on today. Kindly provide an update of the same:\n';
  list.forEach((f, i) => {
    const days = daysSinceApproval(f);
    const daysTxt = days === null ? 'approval date not recorded' : `${days} day${days === 1 ? '' : 's'}`;
    const tag = f.slack_id ? `<@${f.slack_id}>` : (f.sales_rep_name || '—');
    text += `${i + 1}. ${f.of_number || '(no OF#)'} - ${f.customer_name || '—'} - ${daysTxt} - ${tag}\n`;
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
  const forms = snap.docs.map(d => ({ id: d.id, ...d.data() }));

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
