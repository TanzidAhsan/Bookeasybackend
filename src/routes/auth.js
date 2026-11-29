const express = require('express');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { z } = require('zod');
const { validate, HttpError } = require('../middleware');
const { getCommissionPerCompleted } = require('../services/platformFee');
const { SPECIALTIES } = require('../services/specialties');

const TERMS_VERSION = 'doctor-v2';
const DOCUMENT_DIR = path.join(__dirname, '../../private-documents');
const DOCUMENT_FIELDS = ['license', 'degree', 'government_id'];

fs.mkdirSync(DOCUMENT_DIR, { recursive: true });

const documentUpload = multer({
  storage: multer.diskStorage({
    destination: DOCUMENT_DIR,
    filename: (req, file, done) => {
      const extension = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' }[file.mimetype];
      done(null, `${crypto.randomUUID()}${extension}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: DOCUMENT_FIELDS.length, fields: 12, parts: 16 },
  fileFilter: (req, file, done) => {
    if (!DOCUMENT_FIELDS.includes(file.fieldname)) return done(new HttpError(400, 'Unexpected document field'));
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(file.mimetype)) {
      return done(new HttpError(400, 'Documents must be PDF, JPEG, or PNG files'));
    }
    return done(null, true);
  },
});

const email = z.string().trim().email('Enter a valid email address').transform((s) => s.toLowerCase());
const registerSchema = z.object({
  name: z.string().trim().min(1, 'Enter your name').max(100),
  email,
  phone: z.string().trim().regex(/^[+\d][\d\s-]{6,19}$/, 'Enter a valid phone number').optional().or(z.literal('')),
  password: z.string().min(8, 'Use at least 8 characters').max(100),
});
const loginSchema = z.object({ email, password: z.string().min(1, 'Enter your password') });
const doctorApplicationSchema = z.object({
  name: z.string().trim().min(1, 'Enter your full name').max(100),
  email,
  phone: z.string().trim().regex(/^[+\d][\d\s-]{6,19}$/, 'Enter a valid phone number'),
  password: z.string().min(8, 'Use at least 8 characters').max(100),
  title: z.string().trim().refine((value) => SPECIALTIES.includes(value), 'Choose a specialty'),
  bio: z.string().trim().min(1, 'Add a short professional biography').max(1000),
  qualifications: z.string().trim().min(1, 'List your medical qualifications').max(500),
  experience_years: z.coerce.number().int().min(0).max(80),
  terms_accepted: z.literal('true', 'Accept the doctor terms to continue'),
  terms_version: z.literal(TERMS_VERSION, 'The doctor terms have changed. Refresh and review them again'),
  accepted_commission: z.coerce.number().min(0).max(1000000),
});

function hasExpectedSignature(file) {
  const buffer = fs.readFileSync(file.path);
  if (file.mimetype === 'application/pdf') return buffer.subarray(0, 5).toString() === '%PDF-';
  if (file.mimetype === 'image/jpeg') return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (file.mimetype === 'image/png') return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return false;
}

function removeUploadedFiles(files) {
  for (const file of Object.values(files || {}).flat()) {
    try { fs.unlinkSync(file.path); } catch (error) {
      if (error.code !== 'ENOENT') console.error('Unable to remove rejected doctor document:', error.message);
    }
  }
}

module.exports = function authRoutes({ pool, auth }) {
  const r = express.Router();
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: process.env.NODE_ENV === 'test' ? 10000 : 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many attempts. Try again in a few minutes' },
  });
  const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role });

  r.post('/register', limiter, validate(registerSchema), async (req, res) => {
    const { name, email: mail, phone, password } = req.valid.body;
    const [exists] = await pool.query('SELECT 1 FROM users WHERE email = ?', [mail]);
    if (exists.length) throw new HttpError(409, 'That email is already registered');
    const hash = await bcrypt.hash(password, 10);
    const [result] = await pool.query('INSERT INTO users (name, email, phone, password_hash) VALUES (?, ?, ?, ?)', [name, mail, phone || null, hash]);
    const user = publicUser({ id: result.insertId, name, email: mail, phone: phone || null, role: 'customer' });
    res.status(201).json({ user, token: auth.sign(user) });
  });

  r.post('/register-doctor', limiter, documentUpload.fields(DOCUMENT_FIELDS.map((name) => ({ name, maxCount: 1 }))), async (req, res) => {
    const uploaded = req.files || {};
    try {
      const parsed = doctorApplicationSchema.safeParse(req.body);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        throw new HttpError(400, first.message);
      }
      const application = parsed.data;
      const missing = DOCUMENT_FIELDS.filter((field) => !uploaded[field]?.length);
      if (missing.length) throw new HttpError(400, `Upload all required documents: ${missing.join(', ')}`);
      for (const file of Object.values(uploaded).flat()) {
        if (!hasExpectedSignature(file)) throw new HttpError(400, 'A document file does not match its PDF/JPEG/PNG type');
      }
      const currentCommission = await getCommissionPerCompleted(pool);
      if (Number(application.accepted_commission.toFixed(2)) !== currentCommission) {
        throw new HttpError(409, 'The site commission changed. Review the current terms and submit again');
      }

      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const [exists] = await conn.query('SELECT 1 FROM users WHERE email = ? FOR UPDATE', [application.email]);
        if (exists.length) throw new HttpError(409, 'That email is already registered');
        const passwordHash = await bcrypt.hash(application.password, 10);
        const [user] = await conn.query(
          "INSERT INTO users (name, email, phone, password_hash, role) VALUES (?, ?, ?, ?, 'doctor')",
          [application.name, application.email, application.phone, passwordHash],
        );
        const [staff] = await conn.query(
          'INSERT INTO staff (name, title, bio, qualifications, experience_years, active) VALUES (?, ?, ?, ?, ?, 0)',
          [application.name, application.title, application.bio, application.qualifications, application.experience_years],
        );
        await conn.query(
          "INSERT INTO doctor_accounts (staff_id, user_id, status, accepted_terms_version, accepted_commission, terms_accepted_at) VALUES (?, ?, 'pending', ?, ?, CURRENT_TIMESTAMP)",
          [staff.insertId, user.insertId, TERMS_VERSION, currentCommission],
        );
        for (const field of DOCUMENT_FIELDS) {
          const [file] = uploaded[field];
          await conn.query(
            'INSERT INTO doctor_documents (staff_id, document_type, stored_name, original_name, mime_type) VALUES (?, ?, ?, ?, ?)',
            [staff.insertId, field, file.filename, path.basename(file.originalname).slice(0, 255), file.mimetype],
          );
        }
        await conn.commit();
        res.status(201).json({ message: 'Your application was submitted. You can log in now to set up your profile while it awaits admin approval.' });
      } catch (error) {
        await conn.rollback();
        throw error;
      } finally {
        conn.release();
      }
    } catch (error) {
      removeUploadedFiles(uploaded);
      throw error;
    }
  });

  r.post('/login', limiter, validate(loginSchema), async (req, res) => {
    const { email: mail, password } = req.valid.body;
    const [[row]] = await pool.query('SELECT * FROM users WHERE email = ?', [mail]);
    if (!row || !(await bcrypt.compare(password, row.password_hash))) throw new HttpError(401, 'Wrong email or password');
    if (row.role === 'doctor') {
      const [[account]] = await pool.query('SELECT status FROM doctor_accounts WHERE user_id = ?', [row.id]);
      if (!account || ['held', 'rejected', 'removed'].includes(account.status)) {
        const statusMessage = account?.status === 'held'
          ? 'Your doctor portal access is currently on hold. Contact the site administrator.'
          : account?.status === 'rejected'
            ? 'Your doctor application was not approved. Contact the site administrator.'
            : account?.status === 'removed'
              ? 'Your doctor portal access has been removed. Contact the site administrator.'
            : 'Your doctor portal access is unavailable. Contact the site administrator.';
        throw new HttpError(403, statusMessage);
      }
    }
    const user = publicUser(row);
    res.json({ user, token: auth.sign(user) });
  });

  r.get('/me', auth.requireAuth, async (req, res) => {
    const [[row]] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!row) throw new HttpError(401, 'Account no longer exists');
    res.json({ user: publicUser(row) });
  });

  return r;
};
