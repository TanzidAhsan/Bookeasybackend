const jwt = require('jsonwebtoken');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Validates req[source] with a zod schema; parsed data lands in req.valid[source].
const validate = (schema, source = 'body') => (req, res, next) => {
  const result = schema.safeParse(req[source]);
  if (!result.success) {
    const details = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    const first = details[0];
    return res.status(400).json({ error: first.path ? `${first.path}: ${first.message}` : first.message, details });
  }
  req.valid = { ...req.valid, [source]: result.data };
  next();
};

function makeAuth(secret) {
  const sign = (user) => jwt.sign({ sub: user.id, role: user.role }, secret, { expiresIn: '7d' });

  const requireAuth = (req, res, next) => {
    const [scheme, token] = (req.headers.authorization || '').split(' ');
    if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'Please log in' });
    try {
      const p = jwt.verify(token, secret);
      req.user = { id: p.sub, role: p.role };
      next();
    } catch {
      res.status(401).json({ error: 'Your session expired. Please log in again' });
    }
  };

  const requireAdmin = (req, res, next) =>
    req.user?.role === 'admin' ? next() : res.status(403).json({ error: 'Admins only' });

  return { sign, requireAuth, requireAdmin };
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err instanceof require('multer').MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'Each document must be 5 MB or smaller'
      : err.code === 'LIMIT_FILE_COUNT'
        ? 'Upload only the three required documents'
        : 'Invalid document upload';
    return res.status(400).json({ error: message });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON' });
  if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That already exists' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on our side' });
}

module.exports = { HttpError, validate, makeAuth, errorHandler };
