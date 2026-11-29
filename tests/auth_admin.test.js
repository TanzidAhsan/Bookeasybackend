const request = require('supertest');
const { setup, reset, auth, signup, adminToken, seedCatalog, bookReq, MONDAY, NOW } = require('./helpers');

let pool, app, state;
beforeAll(async () => { ({ pool, app, state } = await setup()); });
afterAll(async () => { await pool.end(); });
beforeEach(async () => { await reset(pool); state.now = { ...NOW }; });

describe('auth', () => {
  test('register, duplicate email, login, me', async () => {
    const reg = await request(app).post('/api/auth/register').send({ name: 'Ann', email: 'Ann@Example.com', password: 'password123', phone: '+8801700000000' });
    expect(reg.status).toBe(201);
    expect(reg.body.user).toMatchObject({ email: 'ann@example.com', role: 'customer' });
    expect(reg.body.user.password_hash).toBeUndefined();

    const dup = await request(app).post('/api/auth/register').send({ name: 'Ann', email: 'ann@example.com', password: 'password123' });
    expect(dup.status).toBe(409);

    const login = await request(app).post('/api/auth/login').send({ email: 'ann@example.com', password: 'password123' });
    expect(login.status).toBe(200);
    const me = await request(app).get('/api/auth/me').set(auth(login.body.token));
    expect(me.body.user.name).toBe('Ann');
  });

  test('rejects bad credentials and invalid input', async () => {
    await signup(app);
    expect((await request(app).post('/api/auth/login').send({ email: 'ann@example.com', password: 'wrong-password' })).status).toBe(401);
    expect((await request(app).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'password123' })).status).toBe(401);
    const bad = await request(app).post('/api/auth/register').send({ name: '', email: 'nope', password: 'short' });
    expect(bad.status).toBe(400);
    expect(bad.body.details.length).toBeGreaterThanOrEqual(3);
  });

  test('registration can never create an admin', async () => {
    const res = await request(app).post('/api/auth/register').send({ name: 'Eve', email: 'eve@example.com', password: 'password123', role: 'admin' });
    expect(res.body.user.role).toBe('customer');
  });
});

describe('admin access control', () => {
  test('customers and guests are locked out', async () => {
    const customer = await signup(app);
    expect((await request(app).get('/api/admin/stats')).status).toBe(401);
    expect((await request(app).get('/api/admin/stats').set(auth(customer))).status).toBe(403);
    expect((await request(app).post('/api/admin/services').set(auth(customer)).send({})).status).toBe(403);
    expect((await request(app).post('/api/admin/extra-services').set(auth(customer)).send({})).status).toBe(403);
  });
});

describe('admin management', () => {
  test('admin controls fixed commission and rejects invalid amounts', async () => {
    const admin = await adminToken(pool, app);
    expect((await request(app).get('/api/admin/settings/commission').set(auth(admin))).body).toEqual({ commission_per_completed: 10 });
    expect((await request(app).put('/api/admin/settings/commission').set(auth(admin)).send({ commission_per_completed: 15 })).body)
      .toEqual({ commission_per_completed: 15 });
    expect((await request(app).get('/api/info')).body.commissionPerCompleted).toBe(15);
    expect((await request(app).put('/api/admin/settings/commission').set(auth(admin)).send({ commission_per_completed: -1 })).status).toBe(400);

    const customer = await signup(app);
    expect((await request(app).put('/api/admin/settings/commission').set(auth(customer)).send({ commission_per_completed: 1 })).status).toBe(403);
    expect((await request(app).get('/api/admin/staff').set(auth(admin))).status).toBe(404);
    expect((await request(app).put('/api/admin/staff/1').set(auth(admin)).send({})).status).toBe(404);
  });

  test('approves a doctor application and configures the approved doctor for bookings', async () => {
    const admin = await adminToken(pool, app);
    const svc = await request(app).post('/api/admin/services').set(auth(admin)).send({ name: 'Massage', description: 'Relaxing', price: 2000 });
    expect(svc.status).toBe(201);

    const application = await request(app).post('/api/auth/register-doctor')
      .field('name', 'Rina')
      .field('email', 'rina@example.com')
      .field('phone', '+8801700000000')
      .field('password', 'doctor-password-1')
      .field('title', 'Physiotherapist')
      .field('bio', 'Experienced therapist.')
      .field('qualifications', 'BPT')
      .field('experience_years', '6')
      .field('terms_accepted', 'true')
      .field('terms_version', 'doctor-v2')
      .field('accepted_commission', '10')
      .attach('license', Buffer.from('%PDF-license'), { filename: 'license.pdf', contentType: 'application/pdf' })
      .attach('degree', Buffer.from('%PDF-degree'), { filename: 'degree.pdf', contentType: 'application/pdf' })
      .attach('government_id', Buffer.from('%PDF-id'), { filename: 'id.pdf', contentType: 'application/pdf' });
    expect(application.status).toBe(201);
    const pendingLogin = await request(app).post('/api/auth/login').send({ email: 'rina@example.com', password: 'doctor-password-1' });
    expect(pendingLogin.status).toBe(200);
    const pendingDoctor = pendingLogin.body.token;
    expect((await request(app).get('/api/doctor/profile').set(auth(pendingDoctor))).body.status).toBe('pending');
    expect((await request(app).get('/api/doctor/appointments').set(auth(pendingDoctor))).status).toBe(403);

    const applications = await request(app).get('/api/admin/doctor-applications').set(auth(admin));
    expect(applications.body[0]).toMatchObject({
      name: 'Rina', status: 'pending', accepted_terms_version: 'doctor-v2', accepted_commission: 10,
    });
    const staffId = applications.body[0].staff_id;
    expect((await request(app).get('/api/staff')).body.some((member) => member.id === staffId)).toBe(false);
    const preview = await request(app).get(`/api/admin/doctor-applications/${staffId}/documents/license`).set(auth(admin));
    expect(preview.status).toBe(200);
    expect(preview.headers['content-type']).toMatch(/^application\/pdf/);
    expect(preview.headers['content-disposition']).toBe('inline');
    expect(preview.headers['cache-control']).toBe('private, no-store');
    expect((await request(app).get(`/api/admin/doctor-applications/${staffId}/documents/license`)).status).toBe(401);

    expect((await request(app).patch(`/api/admin/doctor-applications/${staffId}/status`).set(auth(admin)).send({ status: 'approved' })).body)
      .toMatchObject({ staff_id: staffId, status: 'approved' });
    const setup = await request(app).put('/api/doctor/profile').set(auth(pendingDoctor)).send({
      name: 'Rina', title: 'Physiotherapist', bio: 'Experienced therapist.', qualifications: 'BPT',
      experience_years: 6, service_ids: [svc.body.id],
      chambers: [
        {
          name: 'Main chamber', address: '12 Health Street, Dhaka', is_primary: true, active: true,
          hours: [{ weekday: 1, start_time: '10:00', end_time: '14:00' }],
        },
        {
          name: 'North clinic', address: '34 North Road, Dhaka', is_primary: false, active: true,
          hours: [{ weekday: 1, start_time: '09:00', end_time: '17:00' }],
        },
      ],
    });
    expect(setup.status).toBe(200);
    expect(setup.body.profile.practice_address).toBe('12 Health Street, Dhaka');
    expect(setup.body.profile.chambers).toHaveLength(2);

    expect((await request(app).get('/api/staff')).body[0]).toMatchObject({
      name: 'Rina', title: 'Physiotherapist', bio: 'Experienced therapist.', qualifications: 'BPT', experience_years: 6,
      practice_address: '12 Health Street, Dhaka',
    });

    const customer = await signup(app);
    const chamberId = setup.body.profile.chambers[0].id;
    const booked = await bookReq(app, customer, {
      service_id: svc.body.id, staff_id: staffId, chamber_id: chamberId, date: MONDAY,
    });
    expect(booked.status).toBe(201);
    const otherChamberId = setup.body.profile.chambers[1].id;
    const otherPatient = await signup(app, 'other@example.com');
    const otherChamberBooking = await bookReq(app, otherPatient, {
      service_id: svc.body.id, staff_id: staffId, chamber_id: otherChamberId, date: MONDAY,
    });
    expect(otherChamberBooking.body.serial_number).toBe(2);
    const doctorLogin = await request(app).post('/api/auth/login').send({ email: 'rina@example.com', password: 'doctor-password-1' });
    expect(doctorLogin.body.user.role).toBe('doctor');
    const doctor = doctorLogin.body.token;
    expect((await request(app).get('/api/doctor/appointments').set(auth(doctor))).body).toMatchObject({
      total: 2, upcoming: 2, earnedCommission: 0,
    });
    expect((await request(app).get('/api/doctor/appointments').set(auth(customer))).status).toBe(403);
    state.now = { date: MONDAY, minutes: 13 * 60 + 59 };
    const completed = await request(app).patch(`/api/doctor/appointments/${booked.body.id}/complete`).set(auth(doctor));
    expect(completed.body).toMatchObject({ status: 'completed', platform_fee: 10 });
    expect((await request(app).get('/api/doctor/appointments').set(auth(doctor))).body.earnedCommission).toBe(10);
    state.now = { ...NOW };
    // Sunday is not a scheduled chamber day.
    const late = await bookReq(app, await signup(app, 'b@example.com'), {
      service_id: svc.body.id, staff_id: staffId, chamber_id: chamberId, date: '2026-11-29',
    });
    expect(late.status).toBe(400);
    expect((await request(app).patch(`/api/admin/doctor-applications/${staffId}/status`).set(auth(admin)).send({ status: 'held' })).body.status).toBe('held');
    expect((await request(app).post('/api/auth/login').send({ email: 'rina@example.com', password: 'doctor-password-1' })).status).toBe(403);
    expect((await request(app).get('/api/doctor/appointments').set(auth(doctor))).status).toBe(403);
  });

  test('validates service and staff input', async () => {
    const admin = await adminToken(pool, app);
    expect((await request(app).post('/api/admin/services').set(auth(admin)).send({ name: '', price: 5 })).status).toBe(400);
    expect((await request(app).post('/api/admin/staff').set(auth(admin)).send({ name: 'Y' })).status).toBe(404);
  });

  test('deactivated services disappear from the public list', async () => {
    const admin = await adminToken(pool, app);
    const cat = await seedCatalog(pool);
    expect((await request(app).get('/api/services')).body).toHaveLength(2);
    expect((await request(app).delete(`/api/admin/services/${cat.serviceId}`).set(auth(admin))).status).toBe(204);
    expect((await request(app).get('/api/services')).body).toHaveLength(1);
    expect((await request(app).get('/api/admin/services').set(auth(admin))).body).toHaveLength(2);
  });

  test('lists appointments, completes one, cancels another, and reports stats', async () => {
    const admin = await adminToken(pool, app);
    const cat = await seedCatalog(pool);
    const c1 = await signup(app, 'c1@example.com', 'Chris');
    const c2 = await signup(app, 'c2@example.com', 'Dana');
    const a1 = (await bookReq(app, c1, { service_id: cat.serviceId, staff_id: cat.staffA, date: MONDAY })).body;
    const a2 = (await bookReq(app, c2, { service_id: cat.serviceId, staff_id: cat.staffA, date: MONDAY })).body;

    const list = await request(app).get(`/api/admin/appointments?date=${MONDAY}`).set(auth(admin));
    expect(list.body.appointments.map((a) => a.customer_name)).toEqual(['Chris', 'Dana']);
    expect(list.body).toMatchObject({ total: 2, page: 1, pageSize: 50 });
    expect(list.body.appointments[0]).toHaveProperty('customer_email');
    const pageTwo = await request(app).get('/api/admin/appointments?page=2').set(auth(admin));
    expect(pageTwo.body).toMatchObject({ appointments: [], total: 2, page: 2, pageSize: 50 });

    expect((await request(app).patch(`/api/admin/appointments/${a1.id}`).set(auth(admin)).send({ status: 'completed' })).body.status).toBe('completed');
    expect((await request(app).patch(`/api/admin/appointments/${a2.id}`).set(auth(admin)).send({ status: 'cancelled' })).body.status).toBe('cancelled');
    expect((await request(app).patch(`/api/admin/appointments/${a1.id}`).set(auth(admin)).send({ status: 'cancelled' })).status).toBe(409);

    const stats = (await request(app).get('/api/admin/stats').set(auth(admin))).body;
    expect(stats).toMatchObject({
      completed: 1, cancelled: 1, revenue: 500, customers: 2,
      pendingCommission: 0, earnedCommission: 10,
    });
    expect(stats.byService[0]).toEqual({ name: 'Consultation', count: 1 });

    const onlyCancelled = await request(app).get('/api/admin/appointments?status=cancelled').set(auth(admin));
    expect(onlyCancelled.body.appointments).toHaveLength(1);
  });

  test('admin can cancel an appointment on its appointment date', async () => {
    const admin = await adminToken(pool, app);
    const cat = await seedCatalog(pool);
    const c = await signup(app);
    const appt = (await bookReq(app, c, { service_id: cat.serviceId, staff_id: cat.staffA, date: MONDAY })).body;
    state.now = { date: MONDAY, minutes: 10 * 60 + 30 };
    expect((await request(app).patch(`/api/appointments/${appt.id}/cancel`).set(auth(admin))).status).toBe(200);
  });
});
