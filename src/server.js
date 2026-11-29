const config = require('./config');
const { initDatabase, createPool } = require('./db');
const { createApp } = require('./app');

(async () => {
  await initDatabase(config.db);
  const pool = createPool(config.db);
  createApp({ pool }).listen(config.port, () => {
    console.log(`BookEasy API running on http://localhost:${config.port}`);
    console.log(`Database "${config.db.database}" ready. Run "npm run seed" for demo data.`);
  });
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
