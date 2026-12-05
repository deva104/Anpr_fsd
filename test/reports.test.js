// Phase 16: the Reports figures and the shift summary, on fake-clock data made through the
// real API. Every card is checked against SQL written here, not against the report's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayRange, median, shiftAt } from '../src/reports.js';
import { DEVICES, START, USERS, getJson, postJson, sendJson, startTestServer } from './helpers.js';

// START is Friday 15 Jan 2027, 13:30 India time: inside the 06-14 shift.
const DAY = '2027-01-15';

async function day(t) {
  const s = await startTestServer(t);
  const guard = { Cookie: (await s.login('guard')).cookie };
  const admin = { Cookie: (await s.login('admin')).cookie };
  const manual = async (plate, confidence = 98) => (await postJson(`${s.base}/api/ingest/manual`, { deviceId: DEVICES.manual, plate, confidence }, guard)).body;
  const camera = async (plate, confidence) => (await postJson(`${s.base}/ingest/http/${s.tokens.camera}`, { plate, confidence })).body;
  const resolve = (id, action) => sendJson('PATCH', `${s.base}/api/events/${id}/resolve`, { action }, guard);

  // The camera: 10 reads of different plates, 3 of them unsure (below 85): 30%.
  const plates = ['KA05MG1909', 'MH12CD5678', 'GJ01AA1111', 'GJ01AA2222', 'GJ01AA3333', 'GJ01AA4444', 'GJ01AA5555', 'GJ01AA6666', 'GJ01AA7777', 'GJ01AA8888'];
  for (const [i, plate] of plates.entries()) await camera(plate, i < 3 ? 60 : 95);
  // An unregistered visitor seen three times (past the 30 s debounce each time).
  const visits = [];
  for (let i = 0; i < 3; i += 1) {
    s.advance(40);
    visits.push(await manual('GJ01ZZ0001'));
  }
  // Two of those reads resolved by the guard: read at +40 s and +80 s, decided at +140 s and
  // +200 s, so the waits are 100 s and 120 s.
  s.advance(20);
  await resolve(visits[0].eventId, 'approve');
  s.advance(60);
  await resolve(visits[1].eventId, 'deny');
  // A manual open with a reason, a note, and an overstay alert the admin acknowledges.
  await postJson(`${s.base}/api/gate/${DEVICES.manual}/open`, { reason: 'emergency' }, guard);
  await postJson(`${s.base}/api/events/${visits[2].eventId}/notes`, { text: 'Driver showed ID' }, guard);
  const at = START + 600;
  s.db.prepare("INSERT INTO alerts (type, plate, message, created_at) VALUES ('overstay', 'GJ01ZZ0001', 'Visitor GJ01ZZ0001 stayed long', ?)").run(at);
  await sendJson('PATCH', `${s.base}/api/alerts/1/ack`, undefined, admin);
  // Finished stays: two visitors (10 and 30 min) and a resident (ignored for the visitor median).
  const visit = s.db.prepare('INSERT INTO visits (plate, vehicle_id, entered_at, exited_at, duration_s) VALUES (?, ?, ?, ?, ?)');
  visit.run('GJ01ZZ0001', null, at - 600, at, 600);
  visit.run('GJ01AA1111', null, at - 1800, at, 1800);
  visit.run('KA05MG1909', 1, at - 7200, at, 7200);
  return { s, guard, admin };
}

const one = (s, query, ...params) => Object.values(s.db.prepare(query).get(...params))[0];
const column = (s, query, ...params) => s.db.prepare(query).all(...params).map((row) => Object.values(row)[0]);

test('done-when: every card matches SQL', async (t) => {
  const { s, guard } = await day(t);
  const reply = await getJson(`${s.base}/api/reports?from=${DAY}&to=${DAY}`, guard);
  assert.equal(reply.status, 200);
  const { cards, range } = reply.body;
  const window = [range.start, range.end];
  assert.equal(range.end - range.start, 86400);

  const reads = one(s, 'SELECT COUNT(*) FROM events WHERE received_at >= ? AND received_at < ?', ...window);
  assert.equal(cards.reads, reads);
  assert.equal(cards.reads, 13);
  assert.equal(cards.uniquePlates, one(s, 'SELECT COUNT(DISTINCT plate) FROM events WHERE received_at >= ? AND received_at < ?', ...window));
  const automated = one(s, `SELECT COUNT(*) FROM events WHERE received_at >= ? AND received_at < ?
                            AND resolved_by IS NULL AND decision IN ('allowed', 'blocked', 'expired')`, ...window);
  assert.equal(cards.automated, automated);
  assert.equal(cards.automationRate, Math.round((automated / reads) * 1000) / 1000);

  const waits = column(s, 'SELECT resolved_at - received_at FROM events WHERE resolved_at IS NOT NULL AND received_at >= ? AND received_at < ? ORDER BY 1', ...window);
  assert.deepEqual(waits, [100, 120]);
  assert.equal(cards.medianResolveSeconds, 110);
  assert.equal(cards.medianVisitorStaySeconds, 1200, 'the median of the 10 and 30 minute visitor stays');
  assert.equal(cards.overstays, one(s, "SELECT COUNT(*) FROM alerts WHERE type = 'overstay' AND created_at >= ? AND created_at < ?", ...window));
  assert.equal(cards.manualOpens, one(s, "SELECT COUNT(*) FROM gate_commands WHERE trigger = 'manual' AND created_at >= ? AND created_at < ?", ...window));
  assert.deepEqual([cards.overstays, cards.manualOpens], [1, 1]);
});

test('heatmap, daily reads, frequent unregistered plates and device health', async (t) => {
  const { s, guard } = await day(t);
  const { body } = await getJson(`${s.base}/api/reports?from=2027-01-14&to=${DAY}`, guard);

  // Friday (index 4 from Monday), 13:00-13:59: every read of the day.
  assert.equal(body.heatmap.counts.flat().reduce((a, b) => a + b, 0), 13);
  assert.equal(body.heatmap.counts[4][13], one(s, 'SELECT COUNT(*) FROM events'));
  assert.deepEqual(body.daily, [{ day: '2027-01-14', reads: 0 }, { day: DAY, reads: 13 }]);

  assert.deepEqual(body.frequentUnregistered.map((row) => [row.plate, row.reads, row.has_pass]), [['GJ01ZZ0001', 3, false]]);

  const camera = body.devices.find((d) => d.id === DEVICES.camera);
  assert.deepEqual([camera.reads, camera.low_confidence, camera.low_share], [10, 3, 0.3]);
  assert.equal(camera.average_confidence, one(s, 'SELECT ROUND(AVG(confidence), 1) FROM events WHERE device_id = ?', DEVICES.camera));
  assert.equal(camera.warning, 'Main gate camera: 30% low-confidence reads, check angle or lens');
  const manual = body.devices.find((d) => d.id === DEVICES.manual);
  assert.equal(manual.warning, null, 'the simulator never gets the camera hint');
});

test('the range is checked; guards and admins may read it, nobody else', async (t) => {
  const s = await startTestServer(t);
  const guard = { Cookie: (await s.login('guard')).cookie };
  const status = async (query) => (await getJson(`${s.base}/api/reports${query}`, guard)).status;
  assert.equal(await status(''), 200, 'today by default');
  assert.equal(await status('?from=2027-01-20&to=2027-01-10'), 400);
  assert.equal(await status('?from=2027-02-30'), 400);
  assert.equal(await status('?from=2025-01-01&to=2027-01-15'), 400, 'at most 366 days');
  assert.equal((await getJson(`${s.base}/api/reports`)).status, 401);
  assert.deepEqual(dayRange('2027-01-01', '2027-01-31').days, 31);
});

test('shift summary: counts, guard decisions, manual opens with reasons, notes and alerts with who acknowledged', async (t) => {
  const { s, guard } = await day(t);
  const reply = await getJson(`${s.base}/api/reports/shift?date=${DAY}&shift=06-14`, guard);
  assert.equal(reply.status, 200);
  const summary = reply.body;
  assert.deepEqual([summary.shift.label, summary.shift.end - summary.shift.start], ['06:00-14:00', 8 * 3600]);
  assert.equal(summary.counts.reads, one(s, 'SELECT COUNT(*) FROM events WHERE received_at >= ? AND received_at < ?', summary.shift.start, summary.shift.end));
  assert.equal(summary.counts.unresolved, one(s, `SELECT COUNT(*) FROM events WHERE decision IN ('review', 'unknown', 'expired')
                                                   AND resolved_action IS NULL AND received_at >= ? AND received_at < ?`, summary.shift.start, summary.shift.end));
  assert.deepEqual(summary.decisions, [{ username: 'guard', approved: 1, denied: 1 }]);
  assert.deepEqual(summary.manualOpens.map((m) => [m.device_name, m.reason, m.username]), [['Manual gate', 'Emergency vehicle', 'guard']]);
  assert.deepEqual(summary.notes.map((n) => [n.plate, n.text, n.username]), [['GJ01ZZ0001', 'Driver showed ID', 'guard']]);
  assert.deepEqual(summary.alerts.map((a) => [a.type, a.ack_by_name]), [['overstay', 'admin']]);

  // Without parameters: the shift running now. The afternoon shift is empty.
  const current = (await getJson(`${s.base}/api/reports/shift`, guard)).body;
  assert.deepEqual([current.date, current.shift.id], [DAY, '06-14']);
  assert.equal((await getJson(`${s.base}/api/reports/shift?date=${DAY}&shift=14-22`, guard)).body.counts.reads, 0);
  assert.equal((await getJson(`${s.base}/api/reports/shift?date=${DAY}&shift=09-17`, guard)).status, 400);
  assert.equal((await getJson(`${s.base}/api/reports/shift?date=nope`, guard)).status, 400);
  assert.equal(USERS.guard, 2);
});

test('which shift a moment is in, and the median', () => {
  const ist = (text) => Date.parse(`${text}+05:30`) / 1000;
  assert.deepEqual(shiftAt(ist('2027-01-15T06:00:00')), { date: '2027-01-15', shift: '06-14' });
  assert.deepEqual(shiftAt(ist('2027-01-15T21:59:59')), { date: '2027-01-15', shift: '14-22' });
  assert.deepEqual(shiftAt(ist('2027-01-15T22:00:00')), { date: '2027-01-15', shift: '22-06' });
  assert.deepEqual(shiftAt(ist('2027-01-16T05:59:00')), { date: '2027-01-15', shift: '22-06' }, 'after midnight it is still last night\'s shift');
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([1, 2, 3, 10]), 3); // (2 + 3) / 2 rounded
});

test('heatmap strengths: one hue in four steps, and the legend ranges cover every count', async () => {
  const { level, levelRanges } = await import('../public/js/heatmap.js');
  assert.deepEqual([0, 1, 3, 4, 5, 8].map((n) => level(n, 8)), [0, 1, 2, 2, 3, 4]);
  assert.equal(level(0, 0), 0);
  assert.deepEqual(levelRanges(8), [{ level: 1, low: 1, high: 2 }, { level: 2, low: 3, high: 4 }, { level: 3, low: 5, high: 6 }, { level: 4, low: 7, high: 8 }]);
  // With a maximum of 2, two strengths are empty and left out of the legend.
  assert.deepEqual(levelRanges(2).map((r) => [r.level, r.low, r.high]), [[2, 1, 1], [4, 2, 2]]);
  for (let count = 1; count <= 13; count += 1) {
    const range = levelRanges(13).find((r) => count >= r.low && count <= r.high);
    assert.equal(range.level, level(count, 13), `count ${count} sits in its own strength's range`);
  }
});
