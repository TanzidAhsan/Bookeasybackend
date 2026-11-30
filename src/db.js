const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

// Creates the database (if missing) and all tables. Safe to call on every start.
async function initDatabase(cfg) {
  const { database, ...rest } = cfg;
  if (!/^\w+$/.test(database)) throw new Error('DB_NAME may only contain letters, numbers and underscores');
  let conn;
  try {
    conn = await mysql.createConnection({ ...rest, multipleStatements: true });
  } catch (err) {
    err.message = `Cannot connect to MySQL at ${cfg.host}:${cfg.port}. Is XAMPP's MySQL running? (${err.message})`;
    throw err;
  }
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await conn.query(`USE \`${database}\``);
    // Detect older schemas before applying table updates and legacy migrations.
    const [[{ chamberServicesTableCount }]] = await conn.query(
      "SELECT COUNT(*) AS chamberServicesTableCount FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'chamber_services'",
      [database],
    );
    const migrateChamberServices = Number(chamberServicesTableCount) === 0;
    await conn.query(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
    await conn.query("ALTER TABLE users MODIFY COLUMN role ENUM('customer','admin','doctor') NOT NULL DEFAULT 'customer'");

    // Add doctor ownership to services and link owned services to doctor profiles.
    const [serviceColumns] = await conn.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'services'",
      [database],
    );
    if (serviceColumns.some((column) => column.COLUMN_NAME === 'duration_min')) {
      await conn.query('ALTER TABLE services DROP COLUMN duration_min');
    }
    if (!serviceColumns.some((column) => column.COLUMN_NAME === 'owner_staff_id')) {
      await conn.query('ALTER TABLE services ADD COLUMN owner_staff_id INT UNSIGNED NULL AFTER active, ADD INDEX idx_services_owner (owner_staff_id)');
    }
    const [serviceOwnerForeignKeys] = await conn.query(
      "SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'services' AND COLUMN_NAME = 'owner_staff_id' AND REFERENCED_TABLE_NAME = 'staff'",
      [database],
    );
    if (!serviceOwnerForeignKeys.length) {
      await conn.query(
        'ALTER TABLE services ADD CONSTRAINT fk_services_owner_staff FOREIGN KEY (owner_staff_id) REFERENCES staff(id) ON DELETE CASCADE',
      );
    }
    // Move appointments to the date-based daily serial queue.
    const [appointmentColumns] = await conn.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'appointments'",
      [database],
    );
    const hasChamberColumn = appointmentColumns.some((column) => column.COLUMN_NAME === 'chamber_id');
    if (!hasChamberColumn) {
      await conn.query(
        'ALTER TABLE appointments ADD COLUMN chamber_id INT UNSIGNED NULL AFTER staff_id, ADD INDEX idx_appointment_chamber (chamber_id), ADD CONSTRAINT fk_appointment_chamber FOREIGN KEY (chamber_id) REFERENCES chambers(id) ON DELETE SET NULL',
      );
    }
    const [existingAppointmentColumns] = await conn.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'appointments'",
      [database],
    );
    const existingAppointmentFields = new Set(existingAppointmentColumns.map((column) => column.COLUMN_NAME));
    if (!existingAppointmentFields.has('appointment_date')) {
      await conn.query('ALTER TABLE appointments ADD COLUMN appointment_date DATE NULL AFTER service_id');
    }
    if (!existingAppointmentFields.has('serial_number')) {
      await conn.query('ALTER TABLE appointments ADD COLUMN serial_number INT UNSIGNED NULL AFTER appointment_date');
    }
    const [appointmentsToMigrate] = await conn.query(
      "SELECT id, staff_id, DATE_FORMAT(appointment_date, '%Y-%m-%d') AS appointment_date, serial_number, DATE_FORMAT(start_at, '%Y-%m-%d %H:%i:%s') AS start_at FROM appointments ORDER BY staff_id, appointment_date, start_at, id",
    );
    const nextSerialByDoctorDate = new Map();
    for (const appointment of appointmentsToMigrate) {
      const date = appointment.appointment_date || appointment.start_at?.slice(0, 10);
      if (!date) throw new Error(`Appointment ${appointment.id} has no date and cannot be migrated`);
      if (!appointment.appointment_date) {
        await conn.query('UPDATE appointments SET appointment_date = ? WHERE id = ?', [date, appointment.id]);
      }
      const key = `${appointment.staff_id}:${date}`;
      const current = nextSerialByDoctorDate.get(key) || 0;
      if (appointment.serial_number != null) {
        nextSerialByDoctorDate.set(key, Math.max(current, Number(appointment.serial_number)));
      }
    }
    for (const appointment of appointmentsToMigrate) {
      if (appointment.serial_number != null) continue;
      const date = appointment.appointment_date || appointment.start_at.slice(0, 10);
      const key = `${appointment.staff_id}:${date}`;
      const serial = (nextSerialByDoctorDate.get(key) || 0) + 1;
      nextSerialByDoctorDate.set(key, serial);
      await conn.query('UPDATE appointments SET serial_number = ? WHERE id = ?', [serial, appointment.id]);
    }
    await conn.query(`
      ALTER TABLE appointments
        MODIFY COLUMN appointment_date DATE NOT NULL,
        MODIFY COLUMN serial_number INT UNSIGNED NOT NULL,
        MODIFY COLUMN start_at DATETIME NULL,
        MODIFY COLUMN end_at DATETIME NULL
    `);
    const [appointmentIndexes] = await conn.query(
      "SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'appointments'",
      [database],
    );
    const appointmentIndexNames = new Set(appointmentIndexes.map((index) => index.INDEX_NAME));
    if (!appointmentIndexNames.has('idx_staff_date')) {
      await conn.query('ALTER TABLE appointments ADD INDEX idx_staff_date (staff_id, appointment_date)');
    }
    if (!appointmentIndexNames.has('idx_user_date')) {
      await conn.query('ALTER TABLE appointments ADD INDEX idx_user_date (user_id, appointment_date)');
    }
    if (appointmentIndexNames.has('idx_staff_time')) await conn.query('ALTER TABLE appointments DROP INDEX idx_staff_time');
    if (appointmentIndexNames.has('idx_user_time')) await conn.query('ALTER TABLE appointments DROP INDEX idx_user_time');
    if (!appointmentIndexNames.has('uq_appointment_daily_serial')) {
      await conn.query('ALTER TABLE appointments ADD UNIQUE KEY uq_appointment_daily_serial (staff_id, appointment_date, serial_number)');
    }
    // Convert old doctor schedules to the chamber-specific schedule tables.
    await conn.query(`
      INSERT INTO chambers (staff_id, name, address, is_primary, active)
      SELECT s.id, 'Main chamber', COALESCE(NULLIF(TRIM(s.practice_address), ''), 'Address not provided'), 1, s.active
      FROM staff s
      WHERE NOT EXISTS (SELECT 1 FROM chambers c WHERE c.staff_id = s.id)
    `);
    if (migrateChamberServices) {
      await conn.query(`
        INSERT IGNORE INTO chamber_services (chamber_id, service_id)
        SELECT c.id, ss.service_id
        FROM chambers c
        JOIN staff_services ss ON ss.staff_id = c.staff_id
      `);
    }
    await conn.query(`
      INSERT IGNORE INTO chamber_hours (chamber_id, weekday, start_time, end_time)
      SELECT c.id, h.weekday, h.start_time, h.end_time
      FROM staff_hours h
      JOIN chambers c ON c.staff_id = h.staff_id AND c.is_primary = 1
    `);
    if (!hasChamberColumn) {
      await conn.query(`
        UPDATE appointments a
        JOIN chambers c ON c.staff_id = a.staff_id AND c.is_primary = 1
        SET a.chamber_id = c.id
        WHERE a.chamber_id IS NULL
      `);
    }
    await conn.query('DELETE FROM staff_hours');
    // Add the application review and doctor profile fields introduced in later releases.
    const [doctorAccountColumns] = await conn.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'doctor_accounts'",
      [database],
    );
    const doctorAccountFields = new Set(doctorAccountColumns.map((column) => column.COLUMN_NAME));
    const accountMigrations = {
      status: "ENUM('pending','approved','held','rejected','removed') NOT NULL DEFAULT 'approved'",
      accepted_terms_version: 'VARCHAR(30) NULL',
      accepted_commission: 'DECIMAL(10,2) NULL',
      terms_accepted_at: 'TIMESTAMP NULL',
      reviewed_at: 'TIMESTAMP NULL',
    };
    for (const [name, definition] of Object.entries(accountMigrations)) {
      if (!doctorAccountFields.has(name)) await conn.query(`ALTER TABLE doctor_accounts ADD COLUMN ${name} ${definition}`);
    }
    await conn.query("ALTER TABLE doctor_accounts MODIFY COLUMN status ENUM('pending','approved','held','rejected','removed') NOT NULL DEFAULT 'approved'");
    const [settingsColumns] = await conn.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'platform_settings'",
      [database],
    );
    if (!settingsColumns.some((column) => column.COLUMN_NAME === 'commission_per_completed')) {
      await conn.query('ALTER TABLE platform_settings ADD COLUMN commission_per_completed DECIMAL(10,2) NOT NULL DEFAULT 10.00');
    }
    if (settingsColumns.some((column) => column.COLUMN_NAME === 'platform_fee_percent')) {
      await conn.query('ALTER TABLE platform_settings DROP COLUMN platform_fee_percent');
    }
    await conn.query('INSERT IGNORE INTO platform_settings (id, commission_per_completed) VALUES (1, 10.00)');
    const [columns] = await conn.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'staff'",
      [database],
    );
    const existing = new Set(columns.map((column) => column.COLUMN_NAME));
    const profileColumns = {
      bio: "VARCHAR(1000) NOT NULL DEFAULT ''",
      qualifications: "VARCHAR(500) NOT NULL DEFAULT ''",
      experience_years: 'TINYINT UNSIGNED NULL',
      practice_address: "VARCHAR(255) NOT NULL DEFAULT ''",
    };
    for (const [name, definition] of Object.entries(profileColumns)) {
      if (!existing.has(name)) await conn.query(`ALTER TABLE staff ADD COLUMN ${name} ${definition}`);
    }
    // Keep a fixed platform fee snapshot on each appointment for reporting.
    const appointmentFields = new Set(appointmentColumns.map((column) => column.COLUMN_NAME));
    if (!appointmentFields.has('platform_fee')) {
      await conn.query('ALTER TABLE appointments ADD COLUMN platform_fee DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER price');
    }
    if (!appointmentFields.has('total_price')) {
      await conn.query('ALTER TABLE appointments ADD COLUMN total_price DECIMAL(10,2) NULL AFTER platform_fee');
    }
    const totalPriceColumn = appointmentColumns.find((column) => column.COLUMN_NAME === 'total_price');
    if (!totalPriceColumn || totalPriceColumn.IS_NULLABLE === 'YES') {
      await conn.query('UPDATE appointments SET total_price = price + platform_fee WHERE total_price IS NULL');
      await conn.query('ALTER TABLE appointments MODIFY COLUMN total_price DECIMAL(10,2) NOT NULL DEFAULT 0');
    }
    if (appointmentFields.has('platform_fee_percent')) {
      await conn.query('UPDATE appointments SET platform_fee = 0, total_price = price');
      await conn.query('ALTER TABLE appointments DROP COLUMN platform_fee_percent');
    }
  } finally {
    await conn.end();
  }
}

function createPool(cfg) {
  return mysql.createPool({
    ...cfg,
    waitForConnections: true,
    connectionLimit: 10,
    dateStrings: true, // keep DATETIME values as plain 'YYYY-MM-DD HH:MM:SS' strings (no timezone shifting)
    decimalNumbers: true, // return DECIMAL columns as numbers
  });
}

module.exports = { initDatabase, createPool };
