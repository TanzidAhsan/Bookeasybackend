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
const DOCUMENT_TYPES = {
  'application/pdf': { extension: '.pdf', signature: Buffer.from('%PDF-') },
  'image/jpeg': { extension: '.jpg', signature: Buffer.from([0xff, 0xd8, 0xff]) },
  'image/png': { extension: '.png', signature: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
};
const DOCTOR_ACCESS_MESSAGES = {
  held: 'Your doctor portal access is currently on hold. Contact the site administrator.',
  rejected: 'Your doctor application was not approved. Contact the site administrator.',
  removed: 'Your doctor portal access has been removed. Contact the site administrator.',
};

fs.mkdirSync(DOCUMENT_DIR, { recursive: true });

const documentUpload = multer({
  storage: multer.diskStorage({
    destination: DOCUMENT_DIR,
    filename: (req, file, done) => {
      const { extension } = DOCUMENT_TYPES[file.mimetype];
      done(null, `${crypto.randomUUID()}${extension}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: DOCUMENT_FIELDS.length, fields: 12, parts: 16 },
  fileFilter: (req, file, done) => {
    if (!DOCUMENT_FIELDS.includes(file.fieldname)) {
      done(new HttpError(400, 'Unexpected document field'));
      return;
    }
    if (!DOCUMENT_TYPES[file.mimetype]) {
      done(new HttpError(400, 'Documents must be PDF, JPEG, or PNG files'));
      return;
    }
    done(null, true);
  },
});

const email = z
  .string()
  .trim()
  .email('Enter a valid email address')
  .transform((value) => value.toLowerCase());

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
  const documentType = DOCUMENT_TYPES[file.mimetype];
  if (!documentType) return false;

  // The MIME type comes from the upload request, so check the file contents too.
  const contents = fs.readFileSync(file.path);
  return contents.subarray(0, documentType.signature.length).equals(documentType.signature);
}

function removeUploadedFiles(files) {
  for (const file of Object.values(files || {}).flat()) {
    try {
      fs.unlinkSync(file.path);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      console.error('Unable to remove rejected doctor document:', error.message);
    }
  }
}

function parseDoctorApplication(body) {
  const result = doctorApplicationSchema.safeParse(body);
  if (!result.success) {
    throw new HttpError(400, result.error.issues[0].message);
  }
  return result.data;
}

function validateDoctorDocuments(files) {
  const missingDocuments = DOCUMENT_FIELDS.filter((field) => !files[field]?.length);
  if (missingDocuments.length) {
    throw new HttpError(400, `Upload all required documents: ${missingDocuments.join(', ')}`);
  }

  const allDocuments = Object.values(files).flat();
  for (const file of allDocuments) {
    if (!hasExpectedSignature(file)) {
      throw new HttpError(400, 'A document file does not match its PDF/JPEG/PNG type');
    }
  }
}

function validateAcceptedCommission(acceptedCommission, currentCommission) {
  if (Number(acceptedCommission.toFixed(2)) !== currentCommission) {
    throw new HttpError(409, 'The site commission changed. Review the current terms and submit again');
  }
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
  };
}

async function saveDoctorApplication(pool, application, files, commission) {
  const connection = await pool.getConnection();

  try {
    // Keep the user, doctor profile, and uploaded documents in one transaction.
    await connection.beginTransaction();

    const [existingUsers] = await connection.query(
      'SELECT 1 FROM users WHERE email = ? FOR UPDATE',
      [application.email],
    );
    if (existingUsers.length) {
      throw new HttpError(409, 'That email is already registered');
    }

    const passwordHash = await bcrypt.hash(application.password, 10);
    const [user] = await connection.query(
      "INSERT INTO users (name, email, phone, password_hash, role) VALUES (?, ?, ?, ?, 'doctor')",
      [application.name, application.email, application.phone, passwordHash],
    );
    const [staff] = await connection.query(
      'INSERT INTO staff (name, title, bio, qualifications, experience_years, active) VALUES (?, ?, ?, ?, ?, 0)',
      [
        application.name,
        application.title,
        application.bio,
        application.qualifications,
        application.experience_years,
      ],
    );
    await connection.query(
      "INSERT INTO doctor_accounts (staff_id, user_id, status, accepted_terms_version, accepted_commission, terms_accepted_at) VALUES (?, ?, 'pending', ?, ?, CURRENT_TIMESTAMP)",
      [staff.insertId, user.insertId, TERMS_VERSION, commission],
    );

    for (const field of DOCUMENT_FIELDS) {
      const file = files[field][0];
      await connection.query(
        'INSERT INTO doctor_documents (staff_id, document_type, stored_name, original_name, mime_type) VALUES (?, ?, ?, ?, ?)',
        [
          staff.insertId,
          field,
          file.filename,
          path.basename(file.originalname).slice(0, 255),
          file.mimetype,
        ],
      );
    }

    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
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

  async function registerCustomer(req, res) {
    const {
      name,
      email: emailAddress,
      phone,
      password,
    } = req.valid.body;
    const [existingUsers] = await pool.query('SELECT 1 FROM users WHERE email = ?', [emailAddress]);
    if (existingUsers.length) throw new HttpError(409, 'That email is already registered');

    const passwordHash = await bcrypt.hash(password, 10);
    const [result] = await pool.query(
      'INSERT INTO users (name, email, phone, password_hash) VALUES (?, ?, ?, ?)',
      [name, emailAddress, phone || null, passwordHash],
    );
    const user = publicUser({
      id: result.insertId,
      name,
      email: emailAddress,
      phone: phone || null,
      role: 'customer',
    });
    res.status(201).json({ user, token: auth.sign(user) });
  }

  async function submitDoctorApplication(req, res) {
    const uploadedFiles = req.files || {};

    try {
      const application = parseDoctorApplication(req.body);
      validateDoctorDocuments(uploadedFiles);

      const currentCommission = await getCommissionPerCompleted(pool);
      validateAcceptedCommission(application.accepted_commission, currentCommission);
      await saveDoctorApplication(pool, application, uploadedFiles, currentCommission);

      res.status(201).json({
        message: 'Your application was submitted. You can log in now to set up your profile while it awaits admin approval.',
      });
    } catch (error) {
      removeUploadedFiles(uploadedFiles);
      throw error;
    }
  }

  async function login(req, res) {
    const { email: emailAddress, password } = req.valid.body;
    const [[userRow]] = await pool.query('SELECT * FROM users WHERE email = ?', [emailAddress]);

    if (!userRow || !(await bcrypt.compare(password, userRow.password_hash))) {
      throw new HttpError(401, 'Wrong email or password');
    }

    if (userRow.role === 'doctor') {
      const [[doctorAccount]] = await pool.query(
        'SELECT status FROM doctor_accounts WHERE user_id = ?',
        [userRow.id],
      );
      if (!doctorAccount || DOCTOR_ACCESS_MESSAGES[doctorAccount.status]) {
        const message = DOCTOR_ACCESS_MESSAGES[doctorAccount?.status]
          || 'Your doctor portal access is unavailable. Contact the site administrator.';
        throw new HttpError(403, message);
      }
    }

    const user = publicUser(userRow);
    res.json({ user, token: auth.sign(user) });
  }

  async function getCurrentUser(req, res) {
    const [[userRow]] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!userRow) throw new HttpError(401, 'Account no longer exists');
    res.json({ user: publicUser(userRow) });
  }

  r.post('/register', limiter, validate(registerSchema), registerCustomer);
  r.post(
    '/register-doctor',
    limiter,
    documentUpload.fields(DOCUMENT_FIELDS.map((name) => ({ name, maxCount: 1 }))),
    submitDoctorApplication,
  );
  r.post('/login', limiter, validate(loginSchema), login);
  r.get('/me', auth.requireAuth, getCurrentUser);

  return r;
};
