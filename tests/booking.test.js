const request = require('supertest');
const { setup, reset, auth, signup, seedCatalog, bookReq, MONDAY, SUNDAY, NOW } = require('./helpers');
const config = require('../src/config');
const { initDatabase } = require('../src/db');

let pool, app, state, cat;
beforeAll(async () => { ({ pool, app, state } = await setup()); });
afterAll(async () => { await pool.end(); });
beforeEach(async () => {
  await reset(pool);
  state.now = { ...NOW };
  cat = await seedCatalog(pool);
});

test('snapshots the current fixed commission without charging it to the patient', async () => {
  await pool.query('UPDATE platform_settings SET commission_per_completed = 15 WHERE id = 1');
  const token = await signup(app);
  const appointment = await bookReq(app, token, { service_id: cat.serviceId, staff_id: cat.staffA, date: MONDAY });
  expect(appointment.body).toMatchObject({
    appointment_date: MONDAY, serial_number: 1, price: 500, platform_fee: 15, total_price: 500,
  });

  await pool.query('UPDATE platform_settings SET commission_per_completed = 20 WHERE id = 1');
  const saved = await request(app).get('/api/appointments').set(auth(token));
  expect(saved.body[0]).toMatchObject({ serial_number: 1, platform_fee: 15, total_price: 500 });
});

test('info endpoint exposes the business date and booking rules', async () => {
  const res = await request(app).get('/api/info');
  expect(res.body).toMatchObject({ today: NOW.date, windowDays: 60, commissionPerCompleted: 10 });
  expect(res.body).not.toHaveProperty('slotStep');
  expect(res.body).not.toHaveProperty('cancelNoticeHours');
});

test('database migration assigns a date and serial to a legacy timed appointment', async () => {
  const token = await signup(app);
  const appointment = await bookReq(app, token, {
    service_id: cat.serviceId, staff_id: cat.staffA, date: MONDAY,
  });
  await pool.query('ALTER TABLE appointments MODIFY COLUMN appointment_date DATE NULL, MODIFY COLUMN serial_number INT UNSIGNED NULL');
  await pool.query(
    'UPDATE appointments SET appointment_date = NULL, serial_number = NULL, start_at = ?, end_at = ? WHERE id = ?',
    [`${MONDAY} 09:00:00`, `${MONDAY} 09:30:00`, appointment.body.id],
  );

  await initDatabase(config.db);
  const [[migrated]] = await pool.query(
    'SELECT appointment_date, serial_number FROM appointments WHERE id = ?',
    [appointment.body.id],
  );
  expect(migrated).toMatchObject({ appointment_date: MONDAY, serial_number: 1 });
});

test('specialty list is public and doctors expose their selected specialty', async () => {
  expect((await request(app).get('/api/specialties')).body).toContain('General Physician');
  const doctors = await request(app).get('/api/staff');
  expect(doctors.body.find((doctor) => doctor.id === cat.staffA).title).toBe('General Physician');
});

describe('date-based booking', () => {
  test.each([
    ['on a day off', SUNDAY],
    ['in the past', '2026-11-20'],
    ['too far ahead', '2027-06-01'],
    ['an invalid date', 'not-a-date'],
  ])('rejects a date %s', async (_label, date) => {
    const token = await signup(app);
    const res = await bookReq(app, token, { service_id: cat.serviceId, staff_id: cat.staffA, date });
    expect(res.status).toBe(400);
  });

  test('closes same-day bookings when the selected chamber closes', async () => {
    state.now = { date: MONDAY, minutes: 17 * 60 };
    const token = await signup(app);
    const res = await bookReq(app, token, { service_id: cat.serviceId, staff_id: cat.staffA, date: MONDAY });
    expect(res.status).toBe(400);
  });

  test('only allows a service at chambers where the doctor offers it', async () => {
    const [result] = await pool.query(
      "INSERT INTO chambers (staff_id, name, address, is_primary) VALUES (?, 'North clinic', 'North Road', 0)",
      [cat.staffA],
    );
    const northChamberId = result.insertId;
    await pool.query(
      'INSERT INTO chamber_hours (chamber_id, weekday, start_time, end_time) VALUES (?, 1, ?, ?)',
      [northChamberId, '09:00', '17:00'],
    );
    await pool.query('DELETE FROM chamber_services WHERE chamber_id = ? AND service_id = ?', [cat.chamberA, cat.checkupId]);
    await pool.query(
      'INSERT INTO chamber_services (chamber_id, service_id) VALUES (?, ?)',
      [northChamberId, cat.checkupId],
    );
    const token = await signup(app);

    const unavailable = await bookReq(app, token, {
      service_id: cat.checkupId, staff_id: cat.staffA, chamber_id: cat.chamberA, date: MONDAY,
    });
    expect(unavailable.status).toBe(400);
    expect(unavailable.body.error).toMatch(/does not offer .* at this chamber/);

    const available = await bookReq(app, token, {
      service_id: cat.checkupId, staff_id: cat.staffA, chamber_id: northChamberId, date: MONDAY,
    });
    expect(available.status).toBe(201);
  });

  test('rejects a service not offered by the selected doctor and a chamber owned by another doctor', async () => {
    const token = await signup(app);
    expect((await bookReq(app, token, {
      service_id: cat.checkupId, staff_id: cat.staffB, date: MONDAY,
    })).status).toBe(400);
    expect((await bookReq(app, token, {
      service_id: cat.serviceId, staff_id: cat.staffA, chamber_id: cat.chamberB, date: MONDAY,
    })).status).toBe(404);
  });

  test('assigns a daily serial shared across the same doctor’s chambers', async () => {
    const [result] = await pool.query(
      "INSERT INTO chambers (staff_id, name, address, is_primary) VALUES (?, 'North clinic', 'North Road', 0)",
      [cat.staffA],
    );
    const otherChamberId = result.insertId;
    await pool.query(
      'INSERT INTO chamber_hours (chamber_id, weekday, start_time, end_time) VALUES (?, 1, ?, ?)',
      [otherChamberId, '09:00', '17:00'],
    );
    await pool.query(
      'INSERT INTO chamber_services (chamber_id, service_id) VALUES (?, ?)',
      [otherChamberId, cat.serviceId],
    );
    const firstPatient = await signup(app, 'first@example.com');
    const secondPatient = await signup(app, 'second@example.com');
    const first = await bookReq(app, firstPatient, {
      service_id: cat.serviceId, staff_id: cat.staffA, chamber_id: cat.chamberA, date: MONDAY,
    });
    const second = await bookReq(app, secondPatient, {
      service_id: cat.serviceId, staff_id: cat.staffA, chamber_id: otherChamberId, date: MONDAY,
    });
    expect(first.body.serial_number).toBe(1);
    expect(second.body.serial_number).toBe(2);
    expect(second.body.chamber_name).toBe('North clinic');
  });

  test('a patient cannot book the same doctor twice on one date but can book another doctor', async () => {
    const token = await signup(app);
    const first = { service_id: cat.serviceId, staff_id: cat.staffA, date: MONDAY };
    expect((await bookReq(app, token, first)).status).toBe(201);
    const duplicate = await bookReq(app, token, { ...first, service_id: cat.checkupId });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toMatch(/already have an appointment/);
    const otherDoctor = await bookReq(app, token, { ...first, staff_id: cat.staffB });
    expect(otherDoctor.status).toBe(201);
    expect(otherDoctor.body.serial_number).toBe(1);
  });

  test('concurrent bookings receive unique serials in one doctor’s queue', async () => {
    const tokens = await Promise.all(['u1', 'u2', 'u3', 'u4', 'u5'].map((u) => signup(app, `${u}@example.com`)));
    const body = { service_id: cat.serviceId, staff_id: cat.staffA, date: MONDAY };
    const results = await Promise.all(tokens.map((token) => bookReq(app, token, body)));
    expect(results.map((result) => result.status)).toEqual([201, 201, 201, 201, 201]);
    expect(results.map((result) => result.body.serial_number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM appointments');
    expect(n).toBe(5);
  });
});

describe('my appointments and cancelling', () => {
  const make = async (token, date = MONDAY) =>
    (await bookReq(app, token, { service_id: cat.serviceId, staff_id: cat.staffA, date })).body;

  test('requires login and valid input', async () => {
    expect((await request(app).post('/api/appointments').send({})).status).toBe(401);
    const token = await signup(app);
    expect((await bookReq(app, token, { service_id: cat.serviceId, staff_id: cat.staffA, date: 'tomorrow' })).status).toBe(400);
  });

  test('lists only my appointments', async () => {
    const a = await signup(app, 'a@example.com');
    const b = await signup(app, 'b@example.com');
    await make(a);
    expect((await request(app).get('/api/appointments').set(auth(a))).body).toHaveLength(1);
    expect((await request(app).get('/api/appointments').set(auth(b))).body).toHaveLength(0);
  });

  test('cancellation does not reuse a serial number', async () => {
    const a = await signup(app, 'a@example.com');
    const b = await signup(app, 'b@example.com');
    const appt = await make(a);
    const res = await request(app).patch(`/api/appointments/${appt.id}/cancel`).set(auth(a));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('cancelled');
    const next = await make(b);
    expect(next.serial_number).toBe(2);
    expect((await request(app).patch(`/api/appointments/${appt.id}/cancel`).set(auth(a))).status).toBe(409);
  });

  test('customers cannot cancel on the appointment date', async () => {
    const token = await signup(app);
    const appt = await make(token);
    state.now = { date: MONDAY, minutes: 9 * 60 };
    const res = await request(app).patch(`/api/appointments/${appt.id}/cancel`).set(auth(token));
    expect(res.status).toBe(403);
  });

  test("cannot cancel someone else's appointment", async () => {
    const a = await signup(app, 'a@example.com');
    const b = await signup(app, 'b@example.com');
    const appt = await make(a);
    expect((await request(app).patch(`/api/appointments/${appt.id}/cancel`).set(auth(b))).status).toBe(404);
  });
});
