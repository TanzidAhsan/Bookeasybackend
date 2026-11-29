const request = require('supertest');
const { setup, reset, auth, signup, adminToken } = require('./helpers');

let pool, app;
beforeAll(async () => { ({ pool, app } = await setup()); });
afterAll(async () => { await pool.end(); });
beforeEach(async () => { await reset(pool); });

test('admin manages standalone services and follows up on patient requests', async () => {
  const admin = await adminToken(pool, app);
  const created = await request(app).post('/api/admin/extra-services').set(auth(admin)).send({
    name: 'Physical therapy', description: 'Personalized rehabilitation support', price: 1200,
  });
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({ name: 'Physical therapy', price: 1200, active: true });

  expect((await request(app).get('/api/extra-services')).body).toEqual([
    expect.objectContaining({ id: created.body.id, name: 'Physical therapy', price: 1200 }),
  ]);
  expect((await request(app).get('/api/services')).body).toEqual([]);
  expect((await request(app).put(`/api/admin/extra-services/${created.body.id}`).set(auth(admin)).send({
    name: 'Physical therapy', description: 'Personalized rehabilitation support', price: 1200, active: true,
  })).status).toBe(200);

  const customer = await signup(app);
  const submitted = await request(app).post('/api/extra-service-requests').set(auth(customer)).send({
    extra_service_id: created.body.id, message: 'Please contact me about availability.',
  });
  expect(submitted.status).toBe(201);
  expect(submitted.body).toMatchObject({ status: 'new' });

  const list = await request(app).get('/api/admin/extra-service-requests').set(auth(admin));
  expect(list.body[0]).toMatchObject({
    service_name: 'Physical therapy', price: 1200, message: 'Please contact me about availability.',
    status: 'new', customer_email: 'ann@example.com',
  });
  const contacted = await request(app).patch(`/api/admin/extra-service-requests/${submitted.body.id}`).set(auth(admin)).send({ status: 'contacted' });
  expect(contacted.body).toEqual({ id: submitted.body.id, status: 'contacted' });
  expect((await request(app).patch(`/api/admin/extra-service-requests/${submitted.body.id}`).set(auth(admin)).send({ status: 'contacted' })).status).toBe(200);
});

test('extra service requests require a patient and an active service', async () => {
  const admin = await adminToken(pool, app);
  const created = await request(app).post('/api/admin/extra-services').set(auth(admin)).send({
    name: 'Dietitian consultation', description: '', price: 800,
  });
  const customer = await signup(app);
  expect((await request(app).post('/api/extra-service-requests').send({ extra_service_id: created.body.id })).status).toBe(401);
  expect((await request(app).post('/api/extra-service-requests').set(auth(admin)).send({ extra_service_id: created.body.id })).status).toBe(403);
  expect((await request(app).post('/api/extra-service-requests').set(auth(customer)).send({ extra_service_id: 999 })).status).toBe(404);
  expect((await request(app).post('/api/extra-service-requests').set(auth(customer)).send({ extra_service_id: created.body.id, message: 'x'.repeat(501) })).status).toBe(400);

  expect((await request(app).delete(`/api/admin/extra-services/${created.body.id}`).set(auth(admin))).status).toBe(204);
  expect((await request(app).get('/api/extra-services')).body).toEqual([]);
  expect((await request(app).post('/api/extra-service-requests').set(auth(customer)).send({ extra_service_id: created.body.id })).status).toBe(404);
});
