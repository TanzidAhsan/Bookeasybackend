const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setup, reset, auth, adminToken } = require('./helpers');

let pool, app;
beforeAll(async () => { ({ pool, app } = await setup()); });
afterAll(async () => { await pool.end(); });
beforeEach(async () => { await reset(pool); });

async function createApprovedDoctor(email, name) {
  const [user] = await pool.query(
    "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'doctor')",
    [name, email, await bcrypt.hash('password123', 4)],
  );
  const [staff] = await pool.query(
    "INSERT INTO staff (name, title, bio, qualifications, active) VALUES (?, 'General Physician', 'Doctor bio', 'MBBS', 1)",
    [name],
  );
  await pool.query("INSERT INTO doctor_accounts (staff_id, user_id, status) VALUES (?, ?, 'approved')", [staff.insertId, user.insertId]);
  const login = await request(app).post('/api/auth/login').send({ email, password: 'password123' });
  return { token: login.body.token, staffId: staff.insertId };
}

test('doctor creates an owned appointment service and becomes visible to patients', async () => {
  const [serviceColumns] = await pool.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'services'",
  );
  expect(serviceColumns.map((column) => column.COLUMN_NAME)).not.toContain('duration_min');

  const admin = await adminToken(pool, app);
  const doctor = await createApprovedDoctor('doctor@example.com', 'Dr. Sara');
  const profile = await request(app).put('/api/doctor/profile').set(auth(doctor.token)).send({
    name: 'Dr. Sara',
    title: 'General Physician',
    bio: 'Doctor bio',
    qualifications: 'MBBS',
    experience_years: 8,
    service_ids: [],
    chambers: [{
      name: 'Main chamber',
      address: '12 Health Street',
      is_primary: true,
      active: true,
      hours: [{ weekday: 1, start_time: '09:00', end_time: '17:00' }],
    }],
  });
  expect(profile.status).toBe(200);
  expect((await request(app).get('/api/staff')).body).toEqual([]);

  const created = await request(app).post('/api/doctor/services').set(auth(doctor.token)).send({
    name: 'Initial consultation', description: 'First visit', price: 650,
  });
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({ name: 'Initial consultation', price: 650, active: true });

  const visible = await request(app).get('/api/staff');
  expect(visible.body).toHaveLength(1);
  expect(visible.body[0]).toMatchObject({ name: 'Dr. Sara', service_ids: [created.body.id] });
  expect((await request(app).get('/api/services')).body).toEqual([
    expect.objectContaining({ id: created.body.id, name: 'Initial consultation', price: 650 }),
  ]);
  expect((await request(app).get('/api/doctor/services').set(auth(doctor.token))).body).toEqual([
    expect.objectContaining({ id: created.body.id, active: true }),
  ]);
  expect((await request(app).get('/api/admin/services').set(auth(admin))).body).toEqual([]);
  expect(visible.body[0].chambers[0].service_ids).toEqual([created.body.id]);

  const otherDoctor = await createApprovedDoctor('other@example.com', 'Dr. Other');
  expect((await request(app).put(`/api/doctor/services/${created.body.id}`).set(auth(otherDoctor.token)).send({
    name: 'Changed', description: '', price: 0, active: true,
  })).status).toBe(404);
  expect((await request(app).put(`/api/admin/services/${created.body.id}`).set(auth(admin)).send({
    name: 'Changed', description: '', price: 0, active: true,
  })).status).toBe(404);
});

test('doctor can assign different appointment services to different chambers', async () => {
  const doctor = await createApprovedDoctor('chambers@example.com', 'Dr. Sara');
  const created = await request(app).post('/api/doctor/services').set(auth(doctor.token)).send({
    name: 'Consultation', description: '', price: 500,
  });
  const saved = await request(app).put('/api/doctor/profile').set(auth(doctor.token)).send({
    name: 'Dr. Sara',
    title: 'General Physician',
    bio: 'Doctor bio',
    qualifications: 'MBBS',
    experience_years: 8,
    service_ids: [created.body.id],
    chambers: [
      {
        name: 'Main chamber',
        address: '12 Health Street',
        is_primary: true,
        active: true,
        service_ids: [created.body.id],
        hours: [{ weekday: 1, start_time: '09:00', end_time: '17:00' }],
      },
      {
        name: 'North clinic',
        address: '20 North Road',
        is_primary: false,
        active: true,
        service_ids: [],
        hours: [{ weekday: 2, start_time: '10:00', end_time: '16:00' }],
      },
    ],
  });

  expect(saved.status).toBe(200);
  const doctorListing = (await request(app).get('/api/staff')).body[0];
  expect(doctorListing.chambers.map((chamber) => [chamber.name, chamber.service_ids])).toEqual([
    ['Main chamber', [created.body.id]],
    ['North clinic', []],
  ]);
  const profile = await request(app).get('/api/doctor/profile').set(auth(doctor.token));
  expect(profile.body.profile.services).toEqual([
    expect.objectContaining({ id: created.body.id, name: 'Consultation' }),
  ]);
});

test('doctor can edit and hide only their own appointment services', async () => {
  const doctor = await createApprovedDoctor('doctor@example.com', 'Dr. Sara');
  const created = await request(app).post('/api/doctor/services').set(auth(doctor.token)).send({
    name: 'Consultation', description: '', price: 500,
  });
  const updated = await request(app).put(`/api/doctor/services/${created.body.id}`).set(auth(doctor.token)).send({
    name: 'Follow-up consultation', description: 'Return visit', price: 300, active: true,
  });
  expect(updated.status).toBe(200);
  expect(updated.body).toMatchObject({ name: 'Follow-up consultation', price: 300 });
  expect((await request(app).delete(`/api/doctor/services/${created.body.id}`).set(auth(doctor.token))).status).toBe(204);
  expect((await request(app).get('/api/doctor/services').set(auth(doctor.token))).body[0].active).toBe(false);
  expect((await request(app).get('/api/services')).body).toEqual([]);
});
