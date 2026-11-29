const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const config = require('../src/config');
const { initDatabase, createPool } = require('../src/db');
const { createApp } = require('../src/app');

// Fixed "now": Sunday 2026-11-29, 09:00. Monday 2026-11-30 is the first bookable weekday.
const NOW = { date: '2026-11-29', minutes: 9 * 60 };
const MONDAY = '2026-11-30';
const SUNDAY = '2026-11-29';
const chamberByStaff = new Map();

async function setup() {
  await initDatabase(config.db);
  const pool = createPool(config.db);
  const state = { now: { ...NOW } };
  const app = createApp({ pool, clock: () => state.now });
  return { pool, app, state };
}

async function reset(pool) {
  const [documents] = await pool.query('SELECT stored_name FROM doctor_documents');
  for (const document of documents) {
    try { fs.unlinkSync(path.join(__dirname, '../private-documents', document.stored_name)); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  await pool.query('DELETE FROM doctor_documents');
  for (const t of ['appointments', 'extra_service_requests', 'extra_services', 'doctor_accounts', 'staff_services', 'staff_hours', 'staff', 'services', 'users']) {
    await pool.query(`DELETE FROM ${t}`);
  }
  chamberByStaff.clear();
  await pool.query('UPDATE platform_settings SET commission_per_completed = 10 WHERE id = 1');
}

const auth = (token) => ({ Authorization: `Bearer ${token}` });

async function signup(app, email = 'ann@example.com', name = 'Ann') {
  const res = await request(app).post('/api/auth/register').send({ name, email, password: 'password123' });
  return res.body.token;
}

async function adminToken(pool, app) {
  await pool.query("INSERT INTO users (name, email, password_hash, role) VALUES ('Admin', 'admin@example.com', ?, 'admin')", [await bcrypt.hash('password123', 4)]);
  const res = await request(app).post('/api/auth/login').send({ email: 'admin@example.com', password: 'password123' });
  return res.body.token;
}

// Creates two services and two staff (Mon-Fri 09:00-17:00) who both offer the first one.
async function seedCatalog(pool) {
  const [s] = await pool.query("INSERT INTO services (name, price) VALUES ('Consultation', 500)");
  const [s2] = await pool.query("INSERT INTO services (name, price) VALUES ('Check-up', 1500)");
  const staffIds = [];
  for (const name of ['Dr. A', 'Dr. B']) {
    const [st] = await pool.query("INSERT INTO staff (name, title) VALUES (?, 'General Physician')", [name]);
    await pool.query('INSERT INTO staff_services (staff_id, service_id) VALUES (?, ?)', [st.insertId, s.insertId]);
    const [chamber] = await pool.query(
      'INSERT INTO chambers (staff_id, name, address, is_primary) VALUES (?, ?, ?, 1)',
      [st.insertId, 'Main chamber', `${name} Clinic`],
    );
    await pool.query('INSERT INTO chamber_services (chamber_id, service_id) VALUES (?, ?)', [chamber.insertId, s.insertId]);
    chamberByStaff.set(st.insertId, chamber.insertId);
    await pool.query(
      'INSERT INTO chamber_hours (chamber_id, weekday, start_time, end_time) VALUES ?',
      [[1, 2, 3, 4, 5].map((d) => [chamber.insertId, d, '09:00', '17:00'])],
    );
    staffIds.push(st.insertId);
  }
  // Dr. A also does check-ups
  await pool.query('INSERT INTO staff_services (staff_id, service_id) VALUES (?, ?)', [staffIds[0], s2.insertId]);
  await pool.query(
    'INSERT INTO chamber_services (chamber_id, service_id) VALUES (?, ?)',
    [chamberByStaff.get(staffIds[0]), s2.insertId],
  );
  return {
    serviceId: s.insertId,
    checkupId: s2.insertId,
    staffA: staffIds[0],
    staffB: staffIds[1],
    chamberA: chamberByStaff.get(staffIds[0]),
    chamberB: chamberByStaff.get(staffIds[1]),
  };
}

const bookReq = (app, token, body) => request(app).post('/api/appointments').set(auth(token))
  .send({ ...body, chamber_id: body.chamber_id || chamberByStaff.get(body.staff_id) });

module.exports = { setup, reset, auth, signup, adminToken, seedCatalog, bookReq, NOW, MONDAY, SUNDAY };
