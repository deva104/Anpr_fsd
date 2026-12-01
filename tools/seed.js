// Development data. Safe to run any number of times: rows that already exist are left
// alone. Usage:
//   npm run seed                     create anything missing
//   npm run seed -- --rotate-token   also give "Main gate camera" a new token and print it
import config from '../src/config.js';
import { openDb, nowSeconds, transaction } from '../src/db.js';
import { hashPassword, newDeviceToken } from '../src/auth.js';

const DAY = 24 * 60 * 60;
const rotateToken = process.argv.includes('--rotate-token');

// Development logins only. Never deploy these.
const USERS = [
  { username: 'admin', password: 'admin123', role: 'admin' },
  { username: 'guard', password: 'guard123', role: 'guard' },
];

const MANUAL_DEVICE = { name: 'Manual gate', adapterType: 'manual', direction: 'IN' };
// The way out, for the simulator: lets a demo show Inside now emptying and visits ending.
const EXIT_DEVICE = { name: 'Exit lane (manual)', adapterType: 'manual', direction: 'OUT' };
const CAMERA_DEVICE = { name: 'Main gate camera', adapterType: 'generic-http', direction: 'IN' };

function vehicles(now) {
  // The first four are the ones the simulator scenarios rely on. The rest are chosen so
  // that none is one character away from a scenario plate, which keeps "Misread plate"
  // and "Unknown visitor" giving the expected result.
  return [
    { plate: 'KA05MG1909', owner: 'D. Harale', flat: 'A-503', phone: '9800000001', category: 'resident', status: 'allowed' },
    { plate: 'MH12AB1234', owner: 'Ex-tenant', flat: 'B-101', category: 'resident', status: 'blocked', notes: 'Moved out, access revoked' },
    { plate: 'MH14XY7777', owner: 'Plumber', flat: 'C-204', category: 'visitor', status: 'allowed',
      validFrom: now - 3 * DAY, validUntil: now - DAY, notes: 'Visitor pass, ended yesterday' },
    { plate: 'MH12CD5678', owner: 'Security', category: 'staff', status: 'allowed', notes: 'Night shift supervisor' },
    { plate: 'MH12PQ4321', owner: 'S. Patil', flat: 'A-102', phone: '9800000002', category: 'resident', status: 'allowed' },
    { plate: 'MH14GH9087', owner: 'M. Deshpande', flat: 'C-401', phone: '9800000003', category: 'resident', status: 'allowed' },
    { plate: 'KA03NB2468', owner: 'A. Rao', flat: 'B-305', phone: '9800000004', category: 'resident', status: 'allowed' },
    { plate: 'KA51AC7319', owner: 'P. Shetty', flat: 'A-208', category: 'resident', status: 'allowed' },
    { plate: '22BH6543C', owner: 'V. Nair', flat: 'B-503', category: 'resident', status: 'allowed', notes: 'BH series' },
    { plate: 'MH01DE3344', owner: 'R. Jadhav', category: 'delivery', status: 'allowed',
      validFrom: now - DAY, validUntil: now + 30 * DAY, notes: 'Courier, monthly pass' },
    { plate: 'MH12EF0909', owner: 'K. Joshi', category: 'staff', status: 'allowed', notes: 'Housekeeping' },
  ];
}

async function main() {
  const db = openDb();
  const now = nowSeconds();

  // bcrypt is async, so hash before opening the (synchronous) transaction.
  const userRows = [];
  for (const u of USERS) userRows.push({ ...u, hash: await hashPassword(u.password) });

  const findDevice = db.prepare('SELECT id FROM devices WHERE name = ? AND adapter_type = ?');
  const insertDevice = db.prepare(`
    INSERT INTO devices (name, adapter_type, direction, token_hash, token_hint, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`);

  const summary = transaction(db, () => {
    const insertUser = db.prepare(`
      INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (username) DO NOTHING`);
    let usersAdded = 0;
    for (const u of userRows) usersAdded += Number(insertUser.run(u.username, u.hash, u.role, now).changes);

    let manualAdded = 0;
    for (const device of [MANUAL_DEVICE, EXIT_DEVICE]) {
      if (!findDevice.get(device.name, device.adapterType)) {
        insertDevice.run(device.name, device.adapterType, device.direction, null, null, now);
        manualAdded += 1;
      }
    }

    // The camera token can only be printed when it is generated, because only its hash is kept.
    let cameraToken = null;
    const camera = findDevice.get(CAMERA_DEVICE.name, CAMERA_DEVICE.adapterType);
    if (!camera) {
      const t = newDeviceToken();
      insertDevice.run(CAMERA_DEVICE.name, CAMERA_DEVICE.adapterType, CAMERA_DEVICE.direction, t.hash, t.hint, now);
      cameraToken = t.token;
    } else if (rotateToken) {
      const t = newDeviceToken();
      db.prepare('UPDATE devices SET token_hash = ?, token_hint = ? WHERE id = ?').run(t.hash, t.hint, camera.id);
      cameraToken = t.token;
    }

    const insertVehicle = db.prepare(`
      INSERT INTO vehicles (plate, owner_name, flat, phone, category, status, valid_from, valid_until, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (plate) DO NOTHING`);
    let vehiclesAdded = 0;
    for (const v of vehicles(now)) {
      vehiclesAdded += Number(insertVehicle.run(
        v.plate, v.owner, v.flat ?? null, v.phone ?? null, v.category, v.status,
        v.validFrom ?? null, v.validUntil ?? null, v.notes ?? null, now,
      ).changes);
    }

    return { usersAdded, manualAdded, cameraToken, cameraExisted: Boolean(camera), vehiclesAdded };
  });

  // Table names here are fixed strings from this file, never user input.
  const total = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const totals = { users: total('users'), devices: total('devices'), vehicles: total('vehicles') };
  db.close();

  printReport(summary, totals);
}

function printReport(s, totals) {
  const devicesAdded = s.manualAdded + (s.cameraExisted ? 0 : 1);
  console.log(`Database: ${config.dbPath}`);
  console.log(`users     ${totals.users} total (${s.usersAdded} added). Logins: admin/admin123, guard/guard123 (development only)`);
  console.log(`devices   ${totals.devices} total (${devicesAdded} added)`);
  console.log(`vehicles  ${totals.vehicles} total (${s.vehiclesAdded} added)`);

  console.log('');
  if (s.cameraToken) {
    console.log('Token for "Main gate camera" (generic-http). It is shown only now; store it somewhere safe:');
    console.log(`  ${s.cameraToken}`);
    console.log(`  Camera URL: http://localhost:${config.port}/ingest/http/${s.cameraToken}`);
  } else {
    console.log('"Main gate camera" already has a token (only its hash is stored, so it cannot be shown again).');
    console.log('Run "npm run seed -- --rotate-token" to replace it and print the new one.');
  }
}

main().catch((err) => {
  console.error('Seed failed:', err.message);
  process.exitCode = 1;
});
