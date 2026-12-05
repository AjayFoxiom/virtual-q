require('dotenv').config();
const express = require('express');
const cron = require('node-cron');
const { getDarshanSummary, evaluateDate, getSession } = require('./sabarimala');
const { sendMail } = require('./notifier');

const TARGET_DATES = (process.env.TARGET_DATES || '2026-12-14')
  .split(',')
  .map((d) => d.trim())
  .filter(Boolean);
const CRON_SCHEDULE = process.env.CRON_SCHEDULE || '* * * * *';
const ERROR_ALERT_AFTER = Number(process.env.ERROR_ALERT_AFTER || 10);
const PORT = Number(process.env.PORT || 3000);

// In-memory state (no DB)
const state = {
  startedAt: new Date(),
  checks: 0,
  lastCheckAt: null,
  lastResults: [],
  lastError: null,
  consecutiveErrors: 0,
  errorAlertSent: false,
  notifiedDates: new Set(), // dates we already emailed about while they stay open
  running: false,
};

async function runCheck() {
  if (state.running) return { skipped: true };
  state.running = true;
  try {
    const summary = await getDarshanSummary();
    const results = TARGET_DATES.map((d) => evaluateDate(summary, d));

    state.checks++;
    state.lastCheckAt = new Date();
    state.lastResults = results;
    state.lastError = null;
    state.consecutiveErrors = 0;
    state.errorAlertSent = false;

    const summaryLine = results.map((r) => `${r.date}: ${r.open ? 'OPEN' : 'full'} (${r.reason})`).join(' | ');
    console.log(`[check #${state.checks}] ${summaryLine}`);

    for (const r of results) {
      if (r.open && !state.notifiedDates.has(r.date)) {
        await sendMail(
          `Sabarimala Virtual-Q slot OPEN for ${r.date}`,
          [
            `A slot looks available for ${r.date} (${r.reason}).`,
            '',
            'Book now: https://sabarimalaonline.org',
            '',
            `Checked at: ${state.lastCheckAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`,
          ].join('\n'),
        );
        state.notifiedDates.add(r.date);
      } else if (!r.open && state.notifiedDates.has(r.date)) {
        // Filled up again: allow a fresh email next time it opens
        state.notifiedDates.delete(r.date);
      }
    }
    return { results };
  } catch (err) {
    state.lastError = { at: new Date(), message: err.message };
    state.consecutiveErrors++;
    console.error(`[check] Error (${state.consecutiveErrors} in a row): ${err.message}`);

    if (state.consecutiveErrors >= ERROR_ALERT_AFTER && !state.errorAlertSent) {
      state.errorAlertSent = true;
      await sendMail(
        'Sabarimala watcher is failing',
        `The last ${state.consecutiveErrors} checks failed.\nLatest error: ${err.message}\n\nThe watcher keeps retrying; check the server logs.`,
      ).catch((e) => console.error('[mail] Could not send error alert:', e.message));
    }
    return { error: err.message };
  } finally {
    state.running = false;
  }
}

// --once: single check from the command line, then exit
if (process.argv.includes('--once')) {
  runCheck().then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.error ? 1 : 0);
  });
} else {
  const app = express();

  app.get('/', (req, res) => {
    const s = getSession();
    res.json({
      targetDates: TARGET_DATES,
      schedule: CRON_SCHEDULE,
      startedAt: state.startedAt,
      checks: state.checks,
      lastCheckAt: state.lastCheckAt,
      lastResults: state.lastResults,
      lastError: state.lastError,
      consecutiveErrors: state.consecutiveErrors,
      notifiedDates: [...state.notifiedDates],
      loggedInAt: s.loggedInAt,
      hasToken: Boolean(s.token),
    });
  });

  // Healthy = a successful check happened within the last 3 minutes. Returns 503 otherwise.
  app.get('/health', (req, res) => {
    const lastOkAgoSec = state.lastCheckAt ? Math.round((Date.now() - state.lastCheckAt) / 1000) : null;
    const healthy = lastOkAgoSec !== null && lastOkAgoSec <= 180;
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'unhealthy',
      uptimeSec: Math.round(process.uptime()),
      lastSuccessfulCheckAt: state.lastCheckAt,
      lastSuccessfulCheckAgoSec: lastOkAgoSec,
      consecutiveErrors: state.consecutiveErrors,
      lastError: state.lastError,
    });
  });

  app.post('/check', async (req, res) => res.json(await runCheck()));

  app.get('/test-email', async (req, res) => {
    try {
      await sendMail('Sabarimala watcher test email', 'If you got this, email notifications are working.');
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.listen(PORT, () => {
    console.log(`Watcher running on http://localhost:${PORT}  |  dates: ${TARGET_DATES.join(', ')}  |  cron: ${CRON_SCHEDULE}`);
    cron.schedule(CRON_SCHEDULE, runCheck);
    runCheck(); // check immediately on startup

    // Keep-alive: Render free tier sleeps after ~15 min without inbound traffic.
    // Pinging our own public URL goes through Render's proxy, so it counts as traffic.
    // RENDER_EXTERNAL_URL is set automatically by Render; KEEP_ALIVE_URL overrides it.
    const keepAliveUrl =
      process.env.KEEP_ALIVE_URL ||
      (process.env.RENDER_EXTERNAL_URL ? `${process.env.RENDER_EXTERNAL_URL}/health` : null);
    if (keepAliveUrl) {
      cron.schedule(process.env.KEEP_ALIVE_SCHEDULE || '* * * * *', async () => {
        try {
          const r = await fetch(keepAliveUrl, { signal: AbortSignal.timeout(30000) });
          console.log(`[keep-alive] ${keepAliveUrl} -> ${r.status}`);
        } catch (err) {
          console.error(`[keep-alive] ${keepAliveUrl} failed: ${err.message}`);
        }
      });
      console.log(`[keep-alive] Pinging ${keepAliveUrl} every minute`);
    }
  });
}
