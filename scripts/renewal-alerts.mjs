/**
 * Renewal alerts — runs daily via GitHub Actions (.github/workflows/renewal-alerts.yml).
 *
 * Posts a ONE-TIME Slack message to the OF's team channel ~30 days before an
 * auto-renewing signed OF reaches its end date, tagging the Sales Rep, RA and Muskan (RevOps).
 * Each OF is stamped `renewal_alert_sent` so it is never pinged twice.
 *
 * Reads Firestore directly with the same client config the app uses (open rules),
 * so no service account is needed — only the Vite secrets already in the repo.
 */
import { initializeApp } from 'firebase/app';
import { getFirestore, collection, getDocs, doc, updateDoc } from 'firebase/firestore';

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

// Keep in sync with src/utils/slack.js (team channels)
const CHANNELS = { India: 'C0978TZNGM8', Global: 'C09CMHKF231', RJW: 'C0B18PJMKJP' };
// RevOps contact tagged on every renewal alert
const REVOPS_TAG = '<@U08AB8PBFPC>'; // Muskan Katta

// Fire within a small window around the 30-day mark so a skipped cron run still
// catches it; the `renewal_alert_sent` flag guarantees exactly one ping per OF.
const WINDOW_MIN = 28;
const WINDOW_MAX = 30;

function daysUntil(dateStr) {
  if (!dateStr) return null;
  const end = new Date(dateStr);
  if (isNaN(end.getTime())) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  end.setHours(0, 0, 0, 0);
  return Math.round((end - today) / 86400000);
}

async function post(channel, text) {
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
  if (!BOLTIC_URL) { console.error('VITE_BOLTIC_SLACK_URL missing'); process.exit(1); }
  if (!firebaseConfig.projectId) { console.error('Firebase config missing'); process.exit(1); }

  const db = getFirestore(initializeApp(firebaseConfig));
  const snap = await getDocs(collection(db, 'order_forms'));

  let scanned = 0, sent = 0;
  for (const d of snap.docs) {
    const f = { id: d.id, ...d.data() };
    scanned++;
    if (f.status !== 'signed') continue;          // only active signed contracts
    if (f.auto_renewal !== 'Yes') continue;       // only due-for-renewal (auto-renew)
    if (f.renewal_alert_sent) continue;           // already pinged
    const dd = daysUntil(f.end_date);
    if (dd === null || dd < WINDOW_MIN || dd > WINDOW_MAX) continue;

    const channel = CHANNELS[f.sales_team] || CHANNELS.India;
    const hasRep = f.sales_rep_name && f.sales_rep_name.trim() && f.sales_rep_name.trim().toUpperCase() !== 'NA';
    const repTag = !hasRep
      ? 'NA, KAM to take this up'
      : (repSlackId(f) ? `<@${repSlackId(f)}>` : f.sales_rep_name);
    const raTag = (f.ra_email && f.ra_email !== 'NA')
      ? (f.ra_slack_id ? `<@${f.ra_slack_id}>` : (f.ra_name || null))
      : null;

    let text = `🔄 *Renewal due in 30 days* — ${f.customer_name} · *${f.of_number}*\n`;
    text += `• Renews on: ${f.end_date}\n`;
    text += `• Sales Rep: ${repTag}`;
    if (raTag) text += `   ·   RA: ${raTag}`;
    text += `\n• RevOps: ${REVOPS_TAG}\n`;
    if (f.committed_revenue) {
      text += `• Value: ${f.committed_currency || 'INR'} ${Number(f.committed_revenue).toLocaleString((f.committed_currency || 'INR') === 'INR' ? 'en-IN' : 'en-US')}\n`;
    }
    text += `\n_Pls initiate conversation to renegotiate or we shall automatically increase 8% commercials as per applicable clauses._`;

    const ok = await post(channel, text);
    if (ok) {
      await updateDoc(doc(db, 'order_forms', f.id), {
        renewal_alert_sent: true,
        renewal_alert_sent_at: new Date().toISOString(),
      });
      sent++;
      console.log(`✓ Alerted ${f.of_number} (${dd}d → ${f.end_date}) on ${channel}`);
    } else {
      console.warn(`✗ Slack post failed for ${f.of_number} — will retry next run`);
    }
  }

  console.log(`Done. Scanned ${scanned} OFs, sent ${sent} renewal alert(s).`);
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
