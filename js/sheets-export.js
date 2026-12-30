// ═══════════════════════════════════════════════════════════════
//  HEMM Report — sheets-export.js
//  Google Sheets export via Apps Script
//  Apps Script URL loaded from Supabase config table (never hardcoded)
//  Depends: supabase-client.js (getConfig), config.js
// ═══════════════════════════════════════════════════════════════

'use strict';

// ── Clean up stale/invalid cached URLs from localStorage ──────
(function() {
  try {
    // Purge cached URL so all devices immediately use the verified active Apps Script URL
    localStorage.removeItem('hemm_apps_script_url');
  } catch (_) {}
})();

// ── Apps Script URL (loaded at runtime, default to fallback) ──
let APPS_SCRIPT_URL = typeof FALLBACK_APPS_SCRIPT_URL !== 'undefined' ? FALLBACK_APPS_SCRIPT_URL : null;

// ── Retry Queue Constants ────────────────────────────────────
const SHEETS_QUEUE_KEY = 'hemm_sheets_retry_queue';
const SHEETS_MAX_RETRIES = 12;
const SHEETS_RETRY_INTERVAL_MS = 15000; // process queue every 15 seconds
const SHEETS_QUEUE_MAX_AGE_MS = 48 * 60 * 60 * 1000; // drop entries older than 48h
let _sheetsRetryTimer = null;

// ═══════════════════════════════════════════════════════════════
//  CONFIG LOADER
// ═══════════════════════════════════════════════════════════════

// Fetch the Apps Script deployment URL from the 'config' table
// Tries Supabase first, falls back to FALLBACK_APPS_SCRIPT_URL
async function loadSheetsConfig() {
  try {
    if (typeof FALLBACK_APPS_SCRIPT_URL !== 'undefined' && FALLBACK_APPS_SCRIPT_URL) {
      APPS_SCRIPT_URL = FALLBACK_APPS_SCRIPT_URL;
    }

    // Try to get fresh URL from Supabase (with 4s timeout for slow mobile)
    const configPromise = getConfig('apps_script_url');
    const timeoutPromise = new Promise(function(_, reject) {
      setTimeout(function() { reject(new Error('Config load timeout')); }, 4000);
    });

    const { data, error } = await Promise.race([configPromise, timeoutPromise]);
    if (!error && data && data.value) {
      const val = String(data.value).trim();
      // Validate that it looks like a valid Apps Script URL and doesn't contain placeholders
      if (val.startsWith('https://script.google.com/macros/s/') && !val.includes('YOUR_') && !val.includes('PLACEHOLDER')) {
        APPS_SCRIPT_URL = val;
      } else {
        console.warn('loadSheetsConfig: Supabase returned invalid URL, keeping fallback:', val);
      }
    }
    return !!APPS_SCRIPT_URL;
  } catch (err) {
    console.warn('loadSheetsConfig catch:', err);
    return !!APPS_SCRIPT_URL;
  }
}

// ═══════════════════════════════════════════════════════════════
//  SINGLE REPORT — APPEND
// ═══════════════════════════════════════════════════════════════

// Append a single report to Google Sheets (called after operator submits)
// Supports both signature (reportId, report) and (report)
async function appendReportToSheet(reportIdOrReport, report) {
  let payload = null;
  try {
    let finalId = reportIdOrReport;
    let finalReport = report;

    if (typeof reportIdOrReport === 'object' && reportIdOrReport !== null && !report) {
      finalReport = reportIdOrReport;
      finalId = reportIdOrReport.id || reportIdOrReport.firebaseKey || '';
    }

    const eqType = finalReport.equip_type || finalReport.equipType || 'Dumper';
    const targetSheetName = eqType === 'Excavator'
      ? 'Excavator Reports'
      : (eqType === 'Dozer' ? 'Dozer Reports' : 'HEMM Reports');
    payload = {
      mode: 'append',
      sheetName: targetSheetName,
      firebaseKey: finalId,
      report: _formatReportForSheet(finalReport),
    };

    if (!APPS_SCRIPT_URL) {
      const loaded = await loadSheetsConfig();
      if (!loaded) {
        // URL not available — enqueue for automatic retry later
        _enqueueForRetry(payload);
        return { success: false, error: 'Apps Script URL not configured — queued for retry' };
      }
    }

    const result = await _postToAppsScript(payload);

    // If the request failed for any reason, enqueue for retry
    if (!result.success) {
      _enqueueForRetry(payload);
    }

    return result;
  } catch (err) {
    console.error('appendReportToSheet:', err);
    // Enqueue for automatic retry on any exception
    if (payload) _enqueueForRetry(payload);
    return { success: false, error: err.message };
  }
}

// ═══════════════════════════════════════════════════════════════
//  BULK EXPORT — UPSERT
// ═══════════════════════════════════════════════════════════════

// Upsert multiple reports to Google Sheets (add new, update existing)
async function upsertReportsToSheet(reports) {
  try {
    if (!APPS_SCRIPT_URL) {
      const loaded = await loadSheetsConfig();
      if (!loaded) return { success: false, error: 'Apps Script URL not configured' };
    }

    const formatted = reports.map(r => ({
      ..._formatReportForSheet(r),
      firebaseKey: r.id || r.firebaseKey || '',
    }));

    const payload = {
      mode: 'upsert',
      sheetName: 'HEMM Reports',
      reports: formatted,
    };

    return await _postToAppsScript(payload);
  } catch (err) {
    console.error('upsertReportsToSheet:', err);
    return { success: false, error: err.message };
  }
}

// ═══════════════════════════════════════════════════════════════
//  STATUS UPDATE
// ═══════════════════════════════════════════════════════════════

// Update only the status column for a specific report in the sheet
async function updateStatusInSheet(reportId, status) {
  try {
    if (!APPS_SCRIPT_URL) {
      const loaded = await loadSheetsConfig();
      if (!loaded) return { success: false, error: 'Apps Script URL not configured' };
    }

    const payload = {
      mode: 'update_status',
      sheetName: 'HEMM Reports',
      firebaseKey: reportId,
      status: (status || 'pending').toUpperCase(),
      updatedAt: new Date().toLocaleString('en-IN', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    };

    return await _postToAppsScript(payload);
  } catch (err) {
    console.error('updateStatusInSheet:', err);
    return { success: false, error: err.message };
  }
}

// ═══════════════════════════════════════════════════════════════
//  CONVENIENCE — Export All
// ═══════════════════════════════════════════════════════════════

// Export an array of reports to Google Sheets via upsert
async function exportToSheets(reports) {
  if (!reports || !reports.length) {
    return { success: false, error: 'No reports to export' };
  }
  return await upsertReportsToSheet(reports);
}

// ═══════════════════════════════════════════════════════════════
//  INTERNAL HELPERS
// ═══════════════════════════════════════════════════════════════

// Format a report object for the Apps Script payload
// Matches APPSSCRIPT.txt column layout expectations:
//   machine, tipperNo, problems (comma-separated Hindi names),
//   note, status, time, operatorName, operatorFormA, operatorAuth
function _formatReportForSheet(r) {
  // Build comma-separated problems string from the features array
  let problems = '';
  if (Array.isArray(r.problems)) {
    problems = r.problems.join(', ');
  } else if (typeof r.problems === 'string') {
    problems = r.problems;
  }

  return {
    equipType:     r.equip_type || r.equipType || 'Dumper',
    machine:       r.machine || '—',
    tipperNo:      r.tipper_no || r.tipperNo || '—',
    problems:      problems,
    note:          r.note || '',
    status:        r.status || 'pending',
    time:          r.created_at || r.time || new Date().toISOString(),
    operatorName:  r.operator_name || r.operatorName || '—',
    operatorFormA: r.operator_form_a || r.operatorFormA || '—',
    operatorAuth:  r.operator_auth || r.operatorAuth || 'unknown',
    firebaseKey:   r.id || r.firebaseKey || '',
  };
}

// POST JSON payload to the Apps Script endpoint
// Uses 'no-cors' mode to prevent the browser from blocking the cross-origin 302 redirect.
// This ensures that when the request is sent successfully, the browser resolves the fetch
// promise immediately instead of rejecting it with a CORS error, preventing false retries.
async function _postToAppsScript(payload) {
  if (!APPS_SCRIPT_URL) {
    return { success: false, error: 'No Apps Script URL configured' };
  }

  var body = JSON.stringify(payload);

  try {
    await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: body,
      mode: 'no-cors',
    });
    // With no-cors, we cannot read the response, but if fetch doesn't throw,
    // it was successfully dispatched to the network.
    return { success: true, data: null };
  } catch (fetchErr) {
    console.error('_postToAppsScript fetch error:', fetchErr.message);
    return { success: false, error: fetchErr.message };
  }
}


// ═══════════════════════════════════════════════════════════════
//  RETRY QUEUE — Persistent automatic retry for failed syncs
//  Uses localStorage so pending retries survive page refresh
// ═══════════════════════════════════════════════════════════════

function _getRetryQueue() {
  try {
    return JSON.parse(localStorage.getItem(SHEETS_QUEUE_KEY) || '[]');
  } catch (_) {
    return [];
  }
}

function _saveRetryQueue(queue) {
  try {
    localStorage.setItem(SHEETS_QUEUE_KEY, JSON.stringify(queue));
  } catch (_) {}
}

function _enqueueForRetry(payload) {
  const queue = _getRetryQueue();

  // Deduplicate by firebaseKey to avoid sending same report twice
  const key = payload.firebaseKey || (payload.report && payload.report.firebaseKey) || '';
  if (key) {
    const exists = queue.some(item => {
      const ik = item.payload.firebaseKey || (item.payload.report && item.payload.report.firebaseKey) || '';
      return ik === key;
    });
    if (exists) return;
  }

  queue.push({
    payload: payload,
    retries: 0,
    addedAt: Date.now(),
    lastAttempt: 0,
  });
  _saveRetryQueue(queue);
  console.log('[Sheets Queue] Enqueued for retry. Queue size:', queue.length);
}

async function _processRetryQueue() {
  if (!navigator.onLine) return;

  // Ensure URL is loaded before processing
  if (!APPS_SCRIPT_URL) {
    const loaded = await loadSheetsConfig();
    if (!loaded) return;
  }

  const queue = _getRetryQueue();
  if (!queue.length) return;

  const now = Date.now();
  const remaining = [];
  let processed = 0;

  for (const item of queue) {
    // Drop items older than 24 hours
    if (now - item.addedAt > SHEETS_QUEUE_MAX_AGE_MS) {
      console.warn('[Sheets Queue] Dropping expired item:', item.payload.firebaseKey);
      continue;
    }

    // Exponential backoff: 3s, 6s, 12s, 24s, 48s, 96s, 3min, 5min
    const backoffMs = Math.min(3000 * Math.pow(2, item.retries), 300000);
    if (item.lastAttempt && (now - item.lastAttempt) < backoffMs) {
      remaining.push(item);
      continue;
    }

    const result = await _postToAppsScript(item.payload);

    if (result.success) {
      console.log('[Sheets Queue] Retry succeeded for:', item.payload.firebaseKey);
      processed++;
    } else {
      item.retries++;
      item.lastAttempt = now;
      if (item.retries < SHEETS_MAX_RETRIES) {
        remaining.push(item);
        console.warn('[Sheets Queue] Retry #' + item.retries + ' failed for:', item.payload.firebaseKey);
      } else {
        console.error('[Sheets Queue] Max retries reached, dropping:', item.payload.firebaseKey);
      }
    }
  }

  _saveRetryQueue(remaining);
  if (processed > 0) {
    console.log('[Sheets Queue] Processed ' + processed + ' items. Remaining:', remaining.length);
  }
}

// Start the background retry processor
function startSheetsRetryProcessor() {
  if (_sheetsRetryTimer) return;

  // Process any pending items shortly after startup
  setTimeout(function() { _processRetryQueue(); }, 3000);

  // Then check the queue periodically
  _sheetsRetryTimer = setInterval(_processRetryQueue, SHEETS_RETRY_INTERVAL_MS);

  // Also process when the device comes back online
  window.addEventListener('online', function() {
    setTimeout(function() { _processRetryQueue(); }, 2000);
  });
}

// ═══════════════════════════════════════════════════════════════
//  60-DAY DUPLICATE CHECK — Query Sheet or Local Cache
// ═══════════════════════════════════════════════════════════════

async function checkMachineStatusFromSheet(equipType, machine, doorNo) {
  if (!machine || !doorNo) {
    return { ok: true, blocked: false };
  }

  // 1. Check local cache first — if already submitted within 60 days, block immediately
  const localRes = checkMachineStatusLocal(equipType, machine, doorNo);
  if (localRes && localRes.blocked) {
    return localRes;
  }

  // 2. If offline, return local result
  if (!navigator.onLine) {
    return localRes;
  }

  if (!APPS_SCRIPT_URL) {
    await loadSheetsConfig();
  }

  if (APPS_SCRIPT_URL) {
    try {
      const url = APPS_SCRIPT_URL + '?action=check' +
        '&equipType=' + encodeURIComponent(equipType || 'Dumper') +
        '&machine=' + encodeURIComponent(machine || '') +
        '&doorNo=' + encodeURIComponent(doorNo || '') +
        '&_t=' + Date.now();

      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();

      // If Apps Script returns blocked, save to local cache too
      if (data && data.blocked) {
        saveMachineStatusLocal(equipType, machine, doorNo);
        return data;
      }
    } catch (err) {
      console.warn('checkMachineStatusFromSheet Apps Script fallback:', err.message);
    }
  }

  // 3. Fallback: Check Supabase reports table for recent submission within 60 days
  if (typeof SB !== 'undefined' && SB) {
    try {
      const cleanMach = String(machine).trim();
      const cleanDoor = String(doorNo).trim();
      const { data: rows, error } = await SB
        .from('reports')
        .select('created_at')
        .ilike('machine', cleanMach)
        .ilike('tipper_no', cleanDoor)
        .order('created_at', { ascending: false })
        .limit(1);

      if (!error && rows && rows.length > 0 && rows[0].created_at) {
        const lastTime = new Date(rows[0].created_at).getTime();
        if (!isNaN(lastTime)) {
          const diffDays = Math.floor((Date.now() - lastTime) / 86400000);
          if (diffDays < 60) {
            const daysLeft = 60 - diffDays;
            const lastDate = new Date(lastTime).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
            const nextDate = new Date(lastTime + (60 * 86400000)).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
            saveMachineStatusLocal(equipType, machine, doorNo);
            return { ok: true, blocked: true, diffDays, daysLeft, lastDate, nextDate };
          }
        }
      }
    } catch (sbErr) {
      console.warn('checkMachineStatusFromSheet Supabase fallback:', sbErr.message);
    }
  }

  return localRes;
}

function checkMachineStatusLocal(equipType, machine, doorNo) {
  try {
    const cache = JSON.parse(localStorage.getItem('hemm_machine_checks') || '{}');
    const key = (equipType + '_' + machine + '_' + doorNo).toUpperCase();
    const lastTime = cache[key];
    if (lastTime) {
      const diffDays = Math.floor((Date.now() - lastTime) / 86400000);
      if (diffDays < 60) {
        const daysLeft = 60 - diffDays;
        const lastDate = new Date(lastTime).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
        const nextDate = new Date(lastTime + (60 * 86400000)).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
        return { ok: true, blocked: true, diffDays: diffDays, daysLeft: daysLeft, lastDate: lastDate, nextDate: nextDate };
      }
    }
  } catch (_) {}
  return { ok: true, blocked: false };
}

function saveMachineStatusLocal(equipType, machine, doorNo) {
  try {
    const cache = JSON.parse(localStorage.getItem('hemm_machine_checks') || '{}');
    const key = (equipType + '_' + machine + '_' + doorNo).toUpperCase();
    cache[key] = Date.now();
    localStorage.setItem('hemm_machine_checks', JSON.stringify(cache));
  } catch (_) {}
}
