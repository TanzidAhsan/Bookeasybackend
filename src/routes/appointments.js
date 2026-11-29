const express = require('express');
const { z } = require('zod');
const { validate, HttpError } = require('../middleware');
const { APPOINTMENT_SELECT, getAppointment, book } = require('../services/booking');
const { isValidDate } = require('../timeutil');

const bookSchema = z.object({
  service_id: z.number().int().positive(),
  staff_id: z.number().int().positive(),
  chamber_id: z.number().int().positive(),
  date: z.string().refine(isValidDate, 'Use a valid date like 2026-12-01'),
  notes: z.string().trim().max(500).optional(),
});

module.exports = function appointmentRoutes(ctx) {
  const { pool, auth, clock } = ctx;
  const r = express.Router();
  r.use(auth.requireAuth);

  r.get('/', async (req, res) => {
    const [rows] = await pool.query(`${APPOINTMENT_SELECT} WHERE a.user_id = ? ORDER BY a.appointment_date DESC, a.serial_number DESC`, [req.user.id]);
    res.json(rows);
  });

  r.post('/', validate(bookSchema), async (req, res) => {
    const { service_id, staff_id, chamber_id, date, notes } = req.valid.body;
    const appt = await book(pool, ctx, {
      userId: req.user.id,
      serviceId: service_id,
      staffId: staff_id,
      chamberId: chamber_id,
      date,
      notes,
    });
    res.status(201).json(appt);
  });

  r.patch('/:id/cancel', async (req, res) => {
    const appt = await getAppointment(pool, Number(req.params.id) || 0);
    const isAdmin = req.user.role === 'admin';
    if (!appt || (!isAdmin && appt.user_id !== req.user.id)) throw new HttpError(404, 'Appointment not found');
    if (appt.status !== 'booked') throw new HttpError(409, 'Only booked appointments can be cancelled');
    if (!isAdmin && appt.appointment_date <= clock().date) {
      throw new HttpError(403, 'Appointments can only be cancelled before the appointment date. Please contact the clinic for same-day changes');
    }
    await pool.query("UPDATE appointments SET status = 'cancelled' WHERE id = ?", [appt.id]);
    res.json(await getAppointment(pool, appt.id));
  });

  return r;
};
