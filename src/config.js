require('dotenv').config({ quiet: true });

const env = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

const config = {
  port: num(env.PORT, 4000),
  isProd: env.NODE_ENV === 'production',
  jwtSecret: env.JWT_SECRET,
  tz: env.BUSINESS_TZ || 'Asia/Dhaka',
  windowDays: num(env.BOOKING_WINDOW_DAYS, 60),
  db: {
    host: env.DB_HOST || '127.0.0.1',
    port: num(env.DB_PORT, 3306),
    user: env.DB_USER || 'root',
    password: env.DB_PASSWORD || '',
    database: env.DB_NAME || 'bookeasy',
  },
};

if (!config.jwtSecret) {
  if (config.isProd) throw new Error('JWT_SECRET must be set in production');
  config.jwtSecret = 'dev-only-secret-change-me';
}

module.exports = config;
