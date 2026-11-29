const { HttpError } = require('../middleware');
const { isValidDate, weekdayOf, addDays } = require('../timeutil');
const { getCommissionPerCompleted } = require('./platformFee');

const APPOINTMENT_SELECT = `
  SELECT a.id, a.appointment_date, a.serial_number, a.status, a.notes, a.price,
         a.platform_fee, a.total_price, a.created_at,
         a.service_id, s.name AS service_name,
         a.staff_id, st.name AS staff_name,
         a.chamber_id, c.name AS chamber_name, c.address AS chamber_address,
         a.user_id, u.name AS customer_name, u.email AS customer_email, u.phone AS customer_phone
  FROM appointments a
  JOIN services s ON s.id = a.service_id
  JOIN staff st ON st.id = a.staff_id
  LEFT JOIN chambers c ON c.id = a.chamber_id
  JOIN users u ON u.id = a.user_id`;

async function getAppointment(db, id) {
  const [rows] = await db.query(`${APPOINTMENT_SELECT} WHERE a.id = ?`, [id]);
  return rows[0];
}

// Loads and checks that this staff member can perform this active service.
async function loadTarget(db, serviceId, staffId) {
  const [[service]] = await db.query('SELECT * FROM services WHERE id = ? AND active = 1', [serviceId]);
  if (!service) throw new HttpError(404, 'Service not found');
  const [[staff]] = await db.query('SELECT * FROM staff WHERE id = ? AND active = 1', [staffId]);
  if (!staff) throw new HttpError(404, 'Staff member not found');
  const [link] = await db.query('SELECT 1 FROM staff_services WHERE staff_id = ? AND service_id = ?', [staffId, serviceId]);
  if (!link.length) throw new HttpError(400, `${staff.name} does not offer ${service.name}`);
  return { service, staff };
}

const dateAllowed = (date, clock, windowDays) => (
  isValidDate(date) && date >= clock.date && date <= addDays(clock.date, windowDays)
);

async function book(pool, { clock: getNow, config }, { userId, serviceId, staffId, chamberId, date, notes }) {
  const clock = getNow();
  const { service, staff } = await loadTarget(pool, serviceId, staffId);
  if (!dateAllowed(date, clock, config.windowDays)) {
    throw new HttpError(400, `Pick a date from today up to ${config.windowDays} days ahead`);
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [lockedStaff] = await conn.query(
      'SELECT id FROM staff WHERE id = ? AND active = 1 FOR UPDATE',
      [staffId],
    );
    if (!lockedStaff.length) throw new HttpError(404, 'Staff member not found');

    const [chambers] = await conn.query(
      'SELECT id FROM chambers WHERE id = ? AND staff_id = ? AND active = 1 FOR UPDATE',
      [chamberId, staffId],
    );
    if (!chambers.length) throw new HttpError(404, 'Chamber not found');

    const [chamberService] = await conn.query(
      'SELECT 1 FROM chamber_services WHERE chamber_id = ? AND service_id = ?',
      [chamberId, serviceId],
    );
    if (!chamberService.length) {
      throw new HttpError(400, `${staff.name} does not offer ${service.name} at this chamber`);
    }

    const [hours] = await conn.query(
      "SELECT TIME_FORMAT(end_time, '%H:%i') AS end_time FROM chamber_hours WHERE chamber_id = ? AND weekday = ?",
      [chamberId, weekdayOf(date)],
    );
    if (!hours.length) throw new HttpError(400, `${staff.name} is not available on that date`);
    const [endHour, endMinute] = hours[0].end_time.split(':').map(Number);
    if (date === clock.date && clock.minutes >= endHour * 60 + endMinute) {
      throw new HttpError(400, 'Booking for this chamber is closed for today');
    }

    const [existing] = await conn.query(
      "SELECT 1 FROM appointments WHERE user_id = ? AND staff_id = ? AND appointment_date = ? AND status = 'booked' LIMIT 1",
      [userId, staffId, date],
    );
    if (existing.length) throw new HttpError(409, 'You already have an appointment with this doctor on that date');

    const [serialRows] = await conn.query(
      'SELECT COALESCE(MAX(serial_number), 0) + 1 AS next_serial FROM appointments WHERE staff_id = ? AND appointment_date = ?',
      [staffId, date],
    );
    const serialNumber = Number(serialRows[0].next_serial);
    const commission = await getCommissionPerCompleted(conn);
    const [result] = await conn.query(
      'INSERT INTO appointments (user_id, staff_id, chamber_id, service_id, appointment_date, serial_number, notes, price, platform_fee, total_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [userId, staffId, chamberId, serviceId, date, serialNumber, notes || '', service.price, commission, service.price],
    );
    await conn.commit();
    return getAppointment(pool, result.insertId);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { APPOINTMENT_SELECT, getAppointment, loadTarget, book };
