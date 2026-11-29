const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const defaultConfig = require('./config');
const { makeAuth, errorHandler } = require('./middleware');
const { nowIn } = require('./timeutil');

function createApp({ pool, config = defaultConfig, clock } = {}) {
  clock = clock || (() => nowIn(config.tz));
  const auth = makeAuth(config.jwtSecret);
  const ctx = { pool, auth, clock, config };

  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet({
    contentSecurityPolicy: {
      directives: { frameSrc: ["'self'", 'blob:'] },
    },
  }));
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.use('/api/auth', require('./routes/auth')(ctx));
  app.use('/api', require('./routes/catalog')(ctx));
  app.use('/api/appointments', require('./routes/appointments')(ctx));
  app.use('/api/doctor', require('./routes/doctor')(ctx));
  app.use('/api/admin', require('./routes/admin')(ctx));
  app.use('/api', (req, res) => res.status(404).json({ error: 'Route not found' }));

  // In production, serve the built React app from the same server.
  const dist = process.env.CLIENT_DIST || path.join(__dirname, '../../client/dist');
  if (fs.existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist));
    app.use((req, res, next) => (req.method === 'GET' ? res.sendFile(path.join(dist, 'index.html')) : next()));
  }

  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
