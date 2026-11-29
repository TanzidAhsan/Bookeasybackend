const bcrypt = require('bcryptjs');
const config = require('./config');
const { initDatabase, createPool } = require('./db');

const DEMO = { email: 'demo@bookeasy.test', password: 'Demo@12345' };

async function seed(pool, { adminEmail, adminPassword }) {
  const insertUser = async (name, email, password, role) => {
    const [exists] = await pool.query('SELECT 1 FROM users WHERE email = ?', [email]);
    if (exists.length) return false;
    await pool.query('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)', [name, email, await bcrypt.hash(password, 10), role]);
    return true;
  };
  await insertUser('Site Admin', adminEmail, adminPassword, 'admin');
  await insertUser('Demo Customer', DEMO.email, DEMO.password, 'customer');

  const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM services');
  if (n > 0) return { seededCatalog: false };

  const services = [
    ['General Consultation', 'Discuss your health concerns with a doctor.', 500],
    ['Health Check-up', 'Full screening with vitals, blood pressure and a lifestyle review.', 1500],
    ['Physiotherapy Session', 'Hands-on treatment and an exercise plan for pain or recovery.', 1000],
    ['Nutrition Plan', 'Personal diet plan built around your goals and routine.', 800],
  ];
  const ids = [];
  for (const s of services) {
    const [r] = await pool.query('INSERT INTO services (name, description, price) VALUES (?, ?, ?)', s);
    ids.push(r.insertId);
  }

  const staff = [
    ['Dr. Sara Khan', 'General Physician', [ids[0], ids[1]], [1, 2, 3, 4, 5], '09:00', '17:00'],
    ['Imran Ali', 'Physiotherapist', [ids[2]], [0, 1, 2, 3, 4], '10:00', '18:00'],
    ['Nadia Hossain', 'Dietitian', [ids[3], ids[0]], [1, 3, 5, 6], '09:30', '15:30'],
  ];
  for (const [name, title, svc, days, start, end] of staff) {
    const [r] = await pool.query('INSERT INTO staff (name, title) VALUES (?, ?)', [name, title]);
    await pool.query('INSERT INTO staff_services (staff_id, service_id) VALUES ?', [svc.map((s) => [r.insertId, s])]);
    const [chamber] = await pool.query(
      'INSERT INTO chambers (staff_id, name, address, is_primary) VALUES (?, ?, ?, 1)',
      [r.insertId, 'Main chamber', 'BookEasy demo clinic'],
    );
    await pool.query(
      'INSERT INTO chamber_hours (chamber_id, weekday, start_time, end_time) VALUES ?',
      [days.map((d) => [chamber.insertId, d, start, end])],
    );
  }
  return { seededCatalog: true };
}

module.exports = { seed, DEMO };

if (require.main === module) {
  (async () => {
    const adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminPassword) throw new Error('Set ADMIN_PASSWORD in .env before running the seed script.');
    await initDatabase(config.db);
    const pool = createPool(config.db);
    const adminEmail = process.env.ADMIN_EMAIL || 'admin@gmail.com';
    const result = await seed(pool, { adminEmail, adminPassword });
    console.log(result.seededCatalog ? 'Seeded services and staff.' : 'Catalog already has data, left untouched.');
    console.log(`Admin account is ready for ${adminEmail}.`);
    console.log(`Demo customer login: ${DEMO.email} / ${DEMO.password}`);
    await pool.end();
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
