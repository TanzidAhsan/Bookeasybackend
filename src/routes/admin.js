const express = require('express');
const { z } = require('zod');
const { validate, HttpError } = require('../middleware');
const { isValidDate } = require('../timeutil');
const { APPOINTMENT_SELECT, getAppointment } = require('../services/booking');
const { getCommissionPerCompleted } = require('../services/platformFee');
const path = require('path');

const serviceSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(100),
  description: z.string().trim().max(500).default(''),
  price: z.number().min(0).max(1000000),
  active: z.boolean().default(true),
});
const extraServiceSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(100),
  description: z.string().trim().max(500).default(''),
  price: z.number().min(0).max(1000000)
    .refine((value) => Number(value.toFixed(2)) === value, 'Use at most two decimal places'),
  active: z.boolean().default(true),
});
const extraServiceRequestStatusSchema = z.object({ status: z.enum(['new', 'contacted', 'closed']) });
const idParams = z.object({ id: z.coerce.number().int().positive() });

const listQuery = z.object({
  date: z.string().refine(isValidDate, 'Use a valid date').optional(),
  status: z.enum(['booked', 'cancelled', 'completed']).optional(),
  staff_id: z.coerce.number().int().positive().optional(),
  page: z.coerce.number().int().positive().default(1),
});
const APPOINTMENTS_PAGE_SIZE = 50;
const statusSchema = z.object({ status: z.enum(['completed', 'cancelled']) });
const commissionSchema = z.object({
  commission_per_completed: z.number().min(0).max(1000000)
    .refine((value) => Number(value.toFixed(2)) === value, 'Use at most two decimal places'),
});
const applicationStatusSchema = z.object({ status: z.enum(['approved', 'held', 'rejected', 'removed']) });
const documentType = z.enum(['license', 'degree', 'government_id']);
const documentParams = z.object({ staffId: z.coerce.number().int().positive(), type: documentType });
const PRIVATE_DOCUMENT_DIR = path.join(__dirname, '../../private-documents');

module.exports = function adminRoutes({ pool, auth, clock }) {
  const r = express.Router();
  r.use(auth.requireAuth, auth.requireAdmin);

  // ---- Platform commission ----
  r.get('/settings/commission', async (req, res) => {
    res.json({ commission_per_completed: await getCommissionPerCompleted(pool) });
  });

  r.put('/settings/commission', validate(commissionSchema), async (req, res) => {
    const { commission_per_completed } = req.valid.body;
    await pool.query('UPDATE platform_settings SET commission_per_completed = ? WHERE id = 1', [commission_per_completed]);
    res.json({ commission_per_completed: await getCommissionPerCompleted(pool) });
  });

  // ---- Doctor applications ----
  r.get('/doctor-applications', async (req, res) => {
    const [rows] = await pool.query(`
      SELECT s.id AS staff_id, s.name, s.title, s.bio, s.qualifications, s.experience_years,
             s.practice_address,
             u.email, u.phone, da.status, da.accepted_terms_version, da.accepted_commission,
             da.terms_accepted_at, da.reviewed_at
      FROM doctor_accounts da
      JOIN staff s ON s.id = da.staff_id
      JOIN users u ON u.id = da.user_id
      ORDER BY FIELD(da.status, 'pending', 'approved', 'held', 'rejected'), da.terms_accepted_at DESC
    `);
    const [documents] = await pool.query(
      'SELECT staff_id, document_type, original_name, mime_type, uploaded_at FROM doctor_documents ORDER BY document_type',
    );
    const [chambers] = await pool.query(
      'SELECT id, staff_id, name, address, is_primary, active FROM chambers ORDER BY staff_id, is_primary DESC, id',
    );
    const [hours] = await pool.query(
      "SELECT chamber_id, weekday, TIME_FORMAT(start_time, '%H:%i') AS start_time, TIME_FORMAT(end_time, '%H:%i') AS end_time FROM chamber_hours ORDER BY weekday",
    );
    res.json(rows.map((application) => ({
      ...application,
      documents: documents.filter((document) => document.staff_id === application.staff_id),
      chambers: chambers.filter((chamber) => chamber.staff_id === application.staff_id).map((chamber) => ({
        ...chamber,
        active: !!chamber.active,
        is_primary: !!chamber.is_primary,
        hours: hours.filter((entry) => entry.chamber_id === chamber.id)
          .map(({ weekday, start_time, end_time }) => ({ weekday, start_time, end_time })),
      })),
    })));
  });

  r.get('/doctor-applications/:staffId/documents/:type', validate(documentParams, 'params'), async (req, res) => {
    const { staffId, type } = req.valid.params;
    const [[document]] = await pool.query(
      'SELECT stored_name, mime_type FROM doctor_documents WHERE staff_id = ? AND document_type = ?',
      [staffId, type],
    );
    if (!document) throw new HttpError(404, 'Document not found');
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(document.mime_type)) {
      throw new HttpError(415, 'This document type cannot be previewed');
    }
    res
      .type(document.mime_type)
      .set('Content-Disposition', 'inline')
      .set('Cache-Control', 'private, no-store')
      .sendFile(path.join(PRIVATE_DOCUMENT_DIR, path.basename(document.stored_name)));
  });

  r.patch('/doctor-applications/:staffId/status', validate(applicationStatusSchema), async (req, res) => {
    const { status } = req.valid.body;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[application]] = await conn.query(
        'SELECT status FROM doctor_accounts WHERE staff_id = ? FOR UPDATE',
        [req.params.staffId],
      );
      if (!application) throw new HttpError(404, 'Doctor application not found');
      if (['rejected', 'removed'].includes(application.status)) {
        throw new HttpError(409, 'This application is closed and cannot be changed');
      }
      if (status === 'rejected' && application.status !== 'pending') {
        throw new HttpError(409, 'Only pending applications can be rejected');
      }
      if (status === 'held' && application.status !== 'approved') {
        throw new HttpError(409, 'Only approved doctors can be placed on hold');
      }
      const [documents] = await conn.query(
        'SELECT document_type FROM doctor_documents WHERE staff_id = ?',
        [req.params.staffId],
      );
      if (status === 'approved' && new Set(documents.map((document) => document.document_type)).size !== 3) {
        throw new HttpError(409, 'All required documents must be available before approval');
      }
      if (status === 'approved') {
        const [doctor] = await conn.query('SELECT id FROM staff WHERE id = ?', [req.params.staffId]);
        if (!doctor.length) throw new HttpError(404, 'Doctor profile not found');
      }
      await conn.query(
        'UPDATE doctor_accounts SET status = ?, reviewed_at = CURRENT_TIMESTAMP WHERE staff_id = ?',
        [status, req.params.staffId],
      );
      await conn.query('UPDATE staff SET active = ? WHERE id = ?', [status === 'approved', req.params.staffId]);
      await conn.commit();
      res.json({ staff_id: Number(req.params.staffId), status });
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  });

  // ---- Services ----
  r.get('/services', async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM services WHERE owner_staff_id IS NULL ORDER BY active DESC, name');
    res.json(rows.map((s) => ({ ...s, active: !!s.active })));
  });

  r.post('/services', validate(serviceSchema), async (req, res) => {
    const s = req.valid.body;
    const [result] = await pool.query('INSERT INTO services (name, description, price, active) VALUES (?, ?, ?, ?)', [s.name, s.description, s.price, s.active]);
    res.status(201).json({ id: result.insertId, ...s });
  });

  r.put('/services/:id', validate(serviceSchema), async (req, res) => {
    const s = req.valid.body;
    const [result] = await pool.query(
      'UPDATE services SET name=?, description=?, price=?, active=? WHERE id=? AND owner_staff_id IS NULL',
      [s.name, s.description, s.price, s.active, req.params.id],
    );
    if (!result.affectedRows) {
      const [[existing]] = await pool.query('SELECT id FROM services WHERE id = ? AND owner_staff_id IS NULL', [req.params.id]);
      if (!existing) throw new HttpError(404, 'Service not found');
    }
    res.json({ id: Number(req.params.id), ...s });
  });

  // Services with booking history are deactivated instead of deleted.
  r.delete('/services/:id', async (req, res) => {
    const [result] = await pool.query('UPDATE services SET active = 0 WHERE id = ? AND owner_staff_id IS NULL', [req.params.id]);
    if (!result.affectedRows) {
      const [[existing]] = await pool.query('SELECT id FROM services WHERE id = ? AND owner_staff_id IS NULL', [req.params.id]);
      if (!existing) throw new HttpError(404, 'Service not found');
    }
    res.status(204).end();
  });

  // ---- Standalone extra services (not appointment-bookable) ----
  r.get('/extra-services', async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM extra_services ORDER BY active DESC, name');
    res.json(rows.map((service) => ({ ...service, active: !!service.active })));
  });

  r.post('/extra-services', validate(extraServiceSchema), async (req, res) => {
    const service = req.valid.body;
    const [result] = await pool.query(
      'INSERT INTO extra_services (name, description, price, active) VALUES (?, ?, ?, ?)',
      [service.name, service.description, service.price, service.active],
    );
    res.status(201).json({ id: result.insertId, ...service });
  });

  r.put('/extra-services/:id', validate(idParams, 'params'), validate(extraServiceSchema), async (req, res) => {
    const { id } = req.valid.params;
    const service = req.valid.body;
    const [result] = await pool.query(
      'UPDATE extra_services SET name = ?, description = ?, price = ?, active = ? WHERE id = ?',
      [service.name, service.description, service.price, service.active, id],
    );
    if (!result.affectedRows) {
      const [[existing]] = await pool.query('SELECT id FROM extra_services WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Extra service not found');
    }
    res.json({ id, ...service });
  });

  r.delete('/extra-services/:id', validate(idParams, 'params'), async (req, res) => {
    const [result] = await pool.query('UPDATE extra_services SET active = 0 WHERE id = ?', [req.valid.params.id]);
    if (!result.affectedRows) {
      const [[existing]] = await pool.query('SELECT id FROM extra_services WHERE id = ?', [req.valid.params.id]);
      if (!existing) throw new HttpError(404, 'Extra service not found');
    }
    res.status(204).end();
  });

  r.get('/extra-service-requests', async (req, res) => {
    const [rows] = await pool.query(`
      SELECT r.id, r.service_name, r.price, r.message, r.status, r.created_at,
             u.name AS customer_name, u.email AS customer_email, u.phone AS customer_phone
      FROM extra_service_requests r
      JOIN users u ON u.id = r.user_id
      ORDER BY FIELD(r.status, 'new', 'contacted', 'closed'), r.created_at DESC
    `);
    res.json(rows);
  });

  r.patch('/extra-service-requests/:id', validate(idParams, 'params'), validate(extraServiceRequestStatusSchema), async (req, res) => {
    const { id } = req.valid.params;
    const { status } = req.valid.body;
    const [result] = await pool.query('UPDATE extra_service_requests SET status = ? WHERE id = ?', [status, id]);
    if (!result.affectedRows) {
      const [[existing]] = await pool.query('SELECT id FROM extra_service_requests WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Extra service request not found');
    }
    res.json({ id, status });
  });

  // ---- Appointments ----
  r.get('/appointments', validate(listQuery, 'query'), async (req, res) => {
    const { date, status, staff_id, page } = req.valid.query;
    const where = [];
    const params = [];
    if (date) {
      where.push('a.appointment_date = ?');
      params.push(date);
    }
    if (status) {
      where.push('a.status = ?');
      params.push(status);
    }
    if (staff_id) {
      where.push('a.staff_id = ?');
      params.push(staff_id);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const countSql = `SELECT COUNT(*) AS total FROM appointments a ${whereSql}`;
    const [[{ total }]] = await pool.query(countSql, params);
    const offset = (page - 1) * APPOINTMENTS_PAGE_SIZE;
    const dateOrder = date ? 'ASC' : 'DESC';
    const [rows] = await pool.query(
      `${APPOINTMENT_SELECT} ${whereSql}
       ORDER BY a.appointment_date ${dateOrder}, a.serial_number ASC
       LIMIT ? OFFSET ?`,
      [...params, APPOINTMENTS_PAGE_SIZE, offset],
    );
    res.json({ appointments: rows, total, page, pageSize: APPOINTMENTS_PAGE_SIZE });
  });

  r.patch('/appointments/:id', validate(statusSchema), async (req, res) => {
    const appt = await getAppointment(pool, Number(req.params.id) || 0);
    if (!appt) throw new HttpError(404, 'Appointment not found');
    if (appt.status !== 'booked') throw new HttpError(409, `This appointment is already ${appt.status}`);
    await pool.query('UPDATE appointments SET status = ? WHERE id = ?', [req.valid.body.status, appt.id]);
    res.json(await getAppointment(pool, appt.id));
  });

  // ---- Dashboard ----
  r.get('/stats', async (req, res) => {
    const now = clock();
    const [[today]] = await pool.query(
      "SELECT COUNT(*) AS n FROM appointments WHERE appointment_date = ? AND status <> 'cancelled'",
      [now.date],
    );
    const [[upcoming]] = await pool.query(
      "SELECT COUNT(*) AS n FROM appointments WHERE status = 'booked' AND appointment_date >= ?",
      [now.date],
    );
    const [[totals]] = await pool.query(`
      SELECT
        COALESCE(SUM(status = 'completed'), 0) AS completed,
        COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
        COALESCE(SUM(CASE WHEN status = 'completed' THEN price END), 0) AS revenue
      FROM appointments
    `);
    const [[commission]] = await pool.query(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'booked' THEN platform_fee END), 0) AS pending,
        COALESCE(SUM(CASE WHEN status = 'completed' THEN platform_fee END), 0) AS earned
      FROM appointments
    `);
    const [[customers]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE role = 'customer'");
    const [byService] = await pool.query(`
      SELECT s.name, COUNT(*) AS count
      FROM appointments a
      JOIN services s ON s.id = a.service_id
      WHERE a.status <> 'cancelled'
      GROUP BY s.id, s.name
      ORDER BY count DESC
      LIMIT 5
    `);
    res.json({
      today: today.n,
      upcoming: upcoming.n,
      completed: Number(totals.completed),
      cancelled: Number(totals.cancelled),
      revenue: Number(totals.revenue),
      pendingCommission: Number(commission.pending),
      earnedCommission: Number(commission.earned),
      customers: customers.n,
      byService: byService.map((service) => ({
        name: service.name,
        count: Number(service.count),
      })),
    });
  });

  return r;
};
