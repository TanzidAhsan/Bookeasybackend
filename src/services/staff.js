const { HttpError } = require('../middleware');

// Loads doctors with active appointment services and doctor-managed chambers.
async function loadStaff(db, { onlyActive = true, id, includeInactiveChambers = false } = {}) {
  const where = [];
  const params = [];
  if (onlyActive) where.push('active = 1');
  if (id) { where.push('id = ?'); params.push(id); }
  const [staff] = await db.query(`SELECT id, name, title, bio, qualifications, experience_years, practice_address, active FROM staff ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY name`, params);
  if (!staff.length) return [];
  const ids = staff.map((s) => s.id);
  const [links] = await db.query(
    'SELECT ss.staff_id, ss.service_id FROM staff_services ss JOIN services sv ON sv.id = ss.service_id AND sv.active = 1 WHERE ss.staff_id IN (?)',
    [ids],
  );
  const [chambers] = await db.query(
    `SELECT id, staff_id, name, address, is_primary, active FROM chambers
     WHERE staff_id IN (?) ${includeInactiveChambers ? '' : 'AND active = 1'}
     ORDER BY is_primary DESC, id`,
    [ids],
  );
  const chamberIds = chambers.map((chamber) => chamber.id);
  const hours = chamberIds.length
    ? (await db.query(
      "SELECT chamber_id, weekday, TIME_FORMAT(start_time, '%H:%i') AS start_time, TIME_FORMAT(end_time, '%H:%i') AS end_time FROM chamber_hours WHERE chamber_id IN (?) ORDER BY weekday",
      [chamberIds],
    ))[0]
    : [];
  const chamberServices = chamberIds.length
    ? (await db.query(
      'SELECT cs.chamber_id, cs.service_id FROM chamber_services cs JOIN services sv ON sv.id = cs.service_id AND sv.active = 1 WHERE cs.chamber_id IN (?)',
      [chamberIds],
    ))[0]
    : [];
  return staff.map((s) => ({
    ...s,
    active: !!s.active,
    service_ids: links.filter((l) => l.staff_id === s.id).map((l) => l.service_id),
    chambers: chambers.filter((chamber) => chamber.staff_id === s.id).map((chamber) => ({
      ...chamber,
      is_primary: !!chamber.is_primary,
      active: !!chamber.active,
      service_ids: chamberServices.filter((service) => service.chamber_id === chamber.id).map((service) => service.service_id),
      hours: hours.filter((hour) => hour.chamber_id === chamber.id)
        .map(({ weekday, start_time, end_time }) => ({ weekday, start_time, end_time })),
    })),
  }));
}

// Replaces offered services and saves chambers inside an existing transaction.
async function saveStaffDetails(conn, staffId, { service_ids, chambers }) {
  if (service_ids) {
    await conn.query('DELETE FROM staff_services WHERE staff_id = ?', [staffId]);
    if (service_ids.length) await conn.query('INSERT INTO staff_services (staff_id, service_id) VALUES ?', [service_ids.map((s) => [staffId, s])]);
  }
  if (chambers) {
    const [existing] = await conn.query('SELECT id FROM chambers WHERE staff_id = ?', [staffId]);
    const existingIds = new Set(existing.map((chamber) => chamber.id));
    const savedIds = [];
    for (const chamber of chambers) {
      let chamberId = chamber.id;
      if (chamberId && !existingIds.has(chamberId)) {
        throw new HttpError(400, 'A chamber does not belong to this doctor');
      }
      if (chamberId) {
        await conn.query(
          'UPDATE chambers SET name = ?, address = ?, is_primary = ?, active = ? WHERE id = ? AND staff_id = ?',
          [chamber.name, chamber.address, chamber.is_primary, chamber.active, chamberId, staffId],
        );
      } else {
        const [result] = await conn.query(
          'INSERT INTO chambers (staff_id, name, address, is_primary, active) VALUES (?, ?, ?, ?, ?)',
          [staffId, chamber.name, chamber.address, chamber.is_primary, chamber.active],
        );
        chamberId = result.insertId;
      }
      savedIds.push(chamberId);
      await conn.query('DELETE FROM chamber_services WHERE chamber_id = ?', [chamberId]);
      if (chamber.service_ids.length) {
        await conn.query(
          'INSERT INTO chamber_services (chamber_id, service_id) VALUES ?',
          [chamber.service_ids.map((serviceId) => [chamberId, serviceId])],
        );
      }
      await conn.query('DELETE FROM chamber_hours WHERE chamber_id = ?', [chamberId]);
      if (chamber.hours.length) {
        await conn.query(
          'INSERT INTO chamber_hours (chamber_id, weekday, start_time, end_time) VALUES ?',
          [chamber.hours.map((hour) => [chamberId, hour.weekday, hour.start_time, hour.end_time])],
        );
      }
    }
    if (savedIds.length) {
      await conn.query('UPDATE chambers SET active = 0, is_primary = 0 WHERE staff_id = ? AND id NOT IN (?)', [staffId, savedIds]);
    } else {
      await conn.query('UPDATE chambers SET active = 0, is_primary = 0 WHERE staff_id = ?', [staffId]);
    }
  }
}

module.exports = { loadStaff, saveStaffDetails };
