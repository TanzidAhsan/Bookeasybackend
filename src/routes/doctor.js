const express = require('express');
const { z } = require('zod');
const { validate, HttpError } = require('../middleware');
const { APPOINTMENT_SELECT, getAppointment } = require('../services/booking');
const { loadStaff, saveStaffDetails } = require('../services/staff');
const { SPECIALTIES } = require('../services/specialties');

const pageQuery = z.object({ page: z.coerce.number().int().positive().default(1) });
const serviceSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(100),
  description: z.string().trim().max(500).default(''),
  price: z.number().min(0).max(1000000)
    .refine((value) => Number(value.toFixed(2)) === value, 'Use at most two decimal places'),
  active: z.boolean().default(true),
});
const serviceIdParams = z.object({ id: z.coerce.number().int().positive() });
const PAGE_SIZE = 50;
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const hoursSchema = z.array(z.object({
  weekday: z.number().int().min(0).max(6),
  start_time: time,
  end_time: time,
})).refine((hours) => hours.every((row) => row.end_time > row.start_time), 'End time must be after start time')
  .refine((hours) => new Set(hours.map((row) => row.weekday)).size === hours.length, 'Only one block of hours per weekday');
const chamberSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().min(1, 'Enter a chamber name').max(100),
  address: z.string().trim().min(1, 'Enter the chamber address').max(255),
  is_primary: z.boolean(),
  active: z.boolean(),
  service_ids: z.array(z.number().int().positive()).max(100).optional()
    .refine((ids) => !ids || new Set(ids).size === ids.length, 'A service can only be listed once per chamber'),
  hours: hoursSchema,
});
const profileSchema = z.object({
  name: z.string().trim().min(1, 'Enter your name').max(100),
  title: z.string().trim().min(1, 'Choose a specialty').max(100),
  bio: z.string().trim().min(1, 'Add a short professional biography').max(1000),
  qualifications: z.string().trim().min(1, 'List your medical qualifications').max(500),
  experience_years: z.number().int().min(0).max(80),
  service_ids: z.array(z.number().int().positive()).max(100),
  chambers: z.array(chamberSchema).max(20),
}).refine((profile) => {
  const active = profile.chambers.filter((chamber) => chamber.active);
  return active.length === 0 || active.filter((chamber) => chamber.is_primary).length === 1;
}, 'Choose exactly one primary chamber')
  .refine((profile) => profile.chambers.every((chamber) => chamber.active || !chamber.is_primary), 'Inactive chambers cannot be primary')
  .refine((profile) => {
    const ids = profile.chambers.filter((chamber) => chamber.id).map((chamber) => chamber.id);
    return new Set(ids).size === ids.length;
  }, 'A chamber can only be listed once');

module.exports = function doctorRoutes({ pool, auth, clock }) {
  const r = express.Router();
  r.use(auth.requireAuth, (req, res, next) => (
    req.user.role === 'doctor' ? next() : res.status(403).json({ error: 'Doctors only' })
  ));

  async function getDoctorAccount(userId) {
    const [[account]] = await pool.query(
      'SELECT da.staff_id, da.status, s.active FROM doctor_accounts da JOIN staff s ON s.id = da.staff_id WHERE da.user_id = ?',
      [userId],
    );
    if (!account || ['held', 'rejected', 'removed'].includes(account.status)) {
      throw new HttpError(403, 'Doctor portal access is not available');
    }
    return account;
  }

  async function getApprovedStaffId(userId) {
    const account = await getDoctorAccount(userId);
    if (account.status !== 'approved' || !account.active) {
      throw new HttpError(403, 'Complete your doctor profile and wait for admin approval before accessing appointments');
    }
    return account.staff_id;
  }

  r.get('/profile', async (req, res) => {
    const account = await getDoctorAccount(req.user.id);
    const [profile] = await loadStaff(pool, {
      onlyActive: false,
      id: account.staff_id,
      includeInactiveChambers: true,
    });
    const [availableServices] = await pool.query(
      'SELECT id, name, description, price FROM services WHERE active = 1 AND owner_staff_id IS NULL ORDER BY name',
    );
    const [offeredServices] = await pool.query(
      `SELECT sv.id, sv.name, sv.description, sv.price
       FROM staff_services ss JOIN services sv ON sv.id = ss.service_id
       WHERE ss.staff_id = ? AND sv.active = 1 ORDER BY sv.name`,
      [account.staff_id],
    );
    if (profile) profile.services = offeredServices;
    const specialties = profile && SPECIALTIES.includes(profile.title)
      ? SPECIALTIES
      : [...SPECIALTIES, ...(profile ? [profile.title] : [])];
    res.json({ status: account.status, profile, available_services: availableServices, specialties });
  });

  r.put('/profile', validate(profileSchema), async (req, res) => {
    const profile = req.valid.body;
    const account = await getDoctorAccount(req.user.id);
    if (!SPECIALTIES.includes(profile.title)) {
      const [[currentProfile]] = await pool.query('SELECT title FROM staff WHERE id = ?', [account.staff_id]);
      if (profile.title !== currentProfile?.title) throw new HttpError(400, 'Choose a specialty from the available list');
    }
    const uniqueServiceIds = [...new Set(profile.service_ids)];
    const selectedServiceIds = new Set(uniqueServiceIds);
    if (profile.chambers.some((chamber) => (
      (chamber.service_ids ?? uniqueServiceIds).some((serviceId) => !selectedServiceIds.has(serviceId))
    ))) {
      throw new HttpError(400, 'Each chamber can only offer services selected for your profile');
    }
    if (uniqueServiceIds.length) {
      const [services] = await pool.query(
        'SELECT id FROM services WHERE active = 1 AND (owner_staff_id IS NULL OR owner_staff_id = ?) AND id IN (?)',
        [account.staff_id, uniqueServiceIds],
      );
      if (services.length !== uniqueServiceIds.length) throw new HttpError(400, 'Choose only currently available services');
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[lockedAccount]] = await conn.query(
        'SELECT status FROM doctor_accounts WHERE user_id = ? FOR UPDATE',
        [req.user.id],
      );
      if (!lockedAccount || !['pending', 'approved'].includes(lockedAccount.status)) {
        throw new HttpError(403, 'Doctor profile setup is not available for this account');
      }
      await conn.query(
        'UPDATE staff SET name = ?, title = ?, bio = ?, qualifications = ?, experience_years = ? WHERE id = ?',
        [profile.name, profile.title, profile.bio, profile.qualifications, profile.experience_years, account.staff_id],
      );
      await conn.query('UPDATE users SET name = ? WHERE id = ?', [profile.name, req.user.id]);
      await saveStaffDetails(conn, account.staff_id, {
        service_ids: uniqueServiceIds,
        chambers: profile.chambers.map((chamber) => ({
          ...chamber,
          service_ids: chamber.service_ids ?? uniqueServiceIds,
        })),
      });
      const primary = profile.chambers.find((chamber) => chamber.active && chamber.is_primary);
      await conn.query('UPDATE staff SET practice_address = ? WHERE id = ?', [primary?.address || '', account.staff_id]);
      await conn.commit();
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
    const [savedProfile] = await loadStaff(pool, {
      onlyActive: false,
      id: account.staff_id,
      includeInactiveChambers: true,
    });
    res.json({ status: account.status, profile: savedProfile });
  });

  r.get('/services', async (req, res) => {
    const account = await getDoctorAccount(req.user.id);
    const [services] = await pool.query(
      'SELECT id, name, description, price, active FROM services WHERE owner_staff_id = ? ORDER BY active DESC, name',
      [account.staff_id],
    );
    res.json(services.map((service) => ({ ...service, active: !!service.active })));
  });

  r.post('/services', validate(serviceSchema), async (req, res) => {
    const account = await getDoctorAccount(req.user.id);
    const service = req.valid.body;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [result] = await conn.query(
        'INSERT INTO services (name, description, price, active, owner_staff_id) VALUES (?, ?, ?, ?, ?)',
        [service.name, service.description, service.price, service.active, account.staff_id],
      );
      await conn.query('INSERT INTO staff_services (staff_id, service_id) VALUES (?, ?)', [account.staff_id, result.insertId]);
      await conn.query(
        'INSERT IGNORE INTO chamber_services (chamber_id, service_id) SELECT id, ? FROM chambers WHERE staff_id = ? AND active = 1',
        [result.insertId, account.staff_id],
      );
      await conn.commit();
      res.status(201).json({ id: result.insertId, ...service });
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  });

  r.put('/services/:id', validate(serviceIdParams, 'params'), validate(serviceSchema), async (req, res) => {
    const account = await getDoctorAccount(req.user.id);
    const { id } = req.valid.params;
    const service = req.valid.body;
    const [result] = await pool.query(
      'UPDATE services SET name = ?, description = ?, price = ?, active = ? WHERE id = ? AND owner_staff_id = ?',
      [service.name, service.description, service.price, service.active, id, account.staff_id],
    );
    if (!result.affectedRows) {
      const [[existing]] = await pool.query('SELECT id FROM services WHERE id = ? AND owner_staff_id = ?', [id, account.staff_id]);
      if (!existing) throw new HttpError(404, 'Appointment service not found');
    }
    await pool.query('INSERT IGNORE INTO staff_services (staff_id, service_id) VALUES (?, ?)', [account.staff_id, id]);
    res.json({ id, ...service });
  });

  r.delete('/services/:id', validate(serviceIdParams, 'params'), async (req, res) => {
    const account = await getDoctorAccount(req.user.id);
    const { id } = req.valid.params;
    const [result] = await pool.query(
      'UPDATE services SET active = 0 WHERE id = ? AND owner_staff_id = ?',
      [id, account.staff_id],
    );
    if (!result.affectedRows) {
      const [[existing]] = await pool.query('SELECT id FROM services WHERE id = ? AND owner_staff_id = ?', [id, account.staff_id]);
      if (!existing) throw new HttpError(404, 'Appointment service not found');
    }
    res.status(204).end();
  });

  r.get('/appointments', validate(pageQuery, 'query'), async (req, res) => {
    const staffId = await getApprovedStaffId(req.user.id);
    const { page } = req.valid.query;
    const now = clock();
    const [[{ total }]] = await pool.query(
      `SELECT COUNT(*) AS total
       FROM appointments
       WHERE staff_id = ? AND status IN ('booked', 'completed')`,
      [staffId],
    );
    const [[{ upcoming }]] = await pool.query(
      `SELECT COUNT(*) AS upcoming
       FROM appointments
       WHERE staff_id = ? AND status = 'booked' AND appointment_date >= ?`,
      [staffId, now.date],
    );
    const [[{ earnedCommission }]] = await pool.query(
      `SELECT COALESCE(SUM(platform_fee), 0) AS earnedCommission
       FROM appointments
       WHERE staff_id = ? AND status = 'completed'`,
      [staffId],
    );
    const offset = (page - 1) * PAGE_SIZE;
    const [appointments] = await pool.query(
      `${APPOINTMENT_SELECT}
       WHERE a.staff_id = ? AND a.status IN ('booked', 'completed')
       ORDER BY CASE WHEN a.status = 'booked' THEN 0 ELSE 1 END,
                a.appointment_date ASC, a.serial_number ASC
       LIMIT ? OFFSET ?`,
      [staffId, PAGE_SIZE, offset],
    );
    res.json({
      appointments,
      total,
      page,
      pageSize: PAGE_SIZE,
      upcoming: Number(upcoming),
      earnedCommission: Number(earnedCommission),
    });
  });

  r.patch('/appointments/:id/complete', async (req, res) => {
    const staffId = await getApprovedStaffId(req.user.id);
    const appointment = await getAppointment(pool, Number(req.params.id) || 0);
    if (!appointment || appointment.staff_id !== staffId) throw new HttpError(404, 'Appointment not found');
    if (appointment.status !== 'booked') throw new HttpError(409, 'Only booked appointments can be completed');
    const now = clock();
    if (appointment.appointment_date > now.date) throw new HttpError(400, 'An appointment cannot be completed before its appointment date');
    const [result] = await pool.query(
      "UPDATE appointments SET status = 'completed' WHERE id = ? AND staff_id = ? AND status = 'booked'",
      [appointment.id, staffId],
    );
    if (!result.affectedRows) throw new HttpError(409, 'This appointment was already updated');
    res.json(await getAppointment(pool, appointment.id));
  });

  return r;
};
