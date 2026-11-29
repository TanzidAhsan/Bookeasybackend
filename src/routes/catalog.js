const express = require('express');
const { z } = require('zod');
const { validate, HttpError } = require('../middleware');
const { loadStaff } = require('../services/staff');
const { getCommissionPerCompleted } = require('../services/platformFee');
const { SPECIALTIES } = require('../services/specialties');

const extraServiceRequestSchema = z.object({
  extra_service_id: z.coerce.number().int().positive(),
  message: z.string().trim().max(500).default(''),
});

module.exports = function catalogRoutes(ctx) {
  const { pool, auth } = ctx;
  const r = express.Router();

  r.get('/specialties', (req, res) => res.json(SPECIALTIES));

  // Business "today" and booking rules, so the client never relies on the browser's clock.
  r.get('/info', async (req, res) => {
    const { config, clock } = ctx;
    const now = clock();
    const commissionPerCompleted = await getCommissionPerCompleted(pool);
    res.json({ today: now.date, minutes: now.minutes, timezone: config.tz, windowDays: config.windowDays, commissionPerCompleted });
  });

  r.get('/services', async (req, res) => {
    const [rows] = await pool.query('SELECT id, name, description, price FROM services WHERE active = 1 ORDER BY name');
    res.json(rows);
  });

  r.get('/extra-services', async (req, res) => {
    const [rows] = await pool.query(
      'SELECT id, name, description, price FROM extra_services WHERE active = 1 ORDER BY name',
    );
    res.json(rows);
  });

  r.post('/extra-service-requests', auth.requireAuth, validate(extraServiceRequestSchema), async (req, res) => {
    if (req.user.role !== 'customer') throw new HttpError(403, 'Only patients can request extra services');
    const { extra_service_id, message } = req.valid.body;
    const [result] = await pool.query(
      `INSERT INTO extra_service_requests (service_id, service_name, price, user_id, message)
       SELECT id, name, price, ?, ? FROM extra_services WHERE id = ? AND active = 1`,
      [req.user.id, message, extra_service_id],
    );
    if (!result.affectedRows) throw new HttpError(404, 'Extra service not found');
    res.status(201).json({ id: result.insertId, status: 'new' });
  });

  r.get('/staff', async (req, res) => {
    const doctors = await loadStaff(pool);
    res.json(doctors.filter((doctor) => (
      doctor.service_ids.length > 0
      && doctor.chambers.some((chamber) => chamber.active && chamber.service_ids.length > 0 && chamber.hours.length > 0)
    )));
  });

  return r;
};
