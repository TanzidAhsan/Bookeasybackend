# BookEasy Backend

The Express API and MySQL database layer for BookEasy. This repository contains the backend only; the React frontend is maintained separately.

## What it provides

- Customer registration, login, and role-based API access.
- Doctor applications with private verification documents; admins can review and approve applications.
- Doctor profiles, multiple chambers, chamber-specific hours, and appointment services.
- Appointment booking with a concurrency-safe daily serial queue for each doctor.
- Separate admin-managed extra services and patient requests.
- Admin and doctor appointment dashboards, status management, and commission tracking.

Appointments use a date and serial number rather than scheduled durations or time slots. The patient's appointment price is stored as a snapshot; the configured platform commission is recorded for completed appointments and is not collected by this API.

## Technology and requirements

- Node.js 20 or newer and npm
- MySQL (XAMPP works for local development)
- Express 5, `mysql2`, JWT, Zod, `bcryptjs`, and Multer

## Run locally

1. Start MySQL. With XAMPP, start **MySQL** from the XAMPP Control Panel.
2. From this repository directory, install dependencies and create your local environment file:

   ```powershell
   npm install
   Copy-Item .env.example .env
   ```

3. Edit `.env`:
   - Set `JWT_SECRET` to a long, unique random value.
   - Set the MySQL connection values if they differ from your local setup.
   - Set `ADMIN_PASSWORD` to a unique password before seeding.
4. Start the API:

   ```bash
   npm run dev
   ```

The API listens on `http://localhost:4000` by default. Database and tables are initialized on startup. Check `http://localhost:4000/health` for a simple health response.

### Seed local demo data

In another terminal, with MySQL running and `.env` configured, run:

```bash
npm run seed
```

The seed command creates the admin account if it does not exist and adds sample catalog data only when the services catalog is empty. It does not clear or overwrite existing records. It also creates a demo customer account. Use a unique `ADMIN_PASSWORD`; never use sample or development credentials in production.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4000` | HTTP port |
| `NODE_ENV` | — | Set to `production` for production mode |
| `JWT_SECRET` | Development-only fallback | Signing secret; required in production |
| `DB_HOST` | `127.0.0.1` | MySQL host |
| `DB_PORT` | `3306` | MySQL port |
| `DB_USER` | `root` | MySQL user |
| `DB_PASSWORD` | empty | MySQL password |
| `DB_NAME` | `bookeasy` | Application database |
| `BUSINESS_TZ` | `Asia/Dhaka` | Business timezone used for booking dates |
| `BOOKING_WINDOW_DAYS` | `60` | Maximum days ahead available for booking |
| `ADMIN_EMAIL` | `admin@example.com` in `.env.example` | Email for the admin created by the seed command |
| `ADMIN_PASSWORD` | Must be set before seeding | Password for the seeded admin account |
| `TEST_DB_NAME` | `bookeasy_test` | Isolated database used by the test setup |

Keep `.env` private. Do not use the development JWT fallback or sample data credentials in production.

## API overview

All API routes are under `/api`. The frontend calls these relative paths and, during local development, its Vite server proxies them to this API.

| Area | Routes | Purpose |
| --- | --- | --- |
| Authentication | `/auth/register`, `/auth/login`, `/auth/me`, `/auth/register-doctor` | Customer accounts, login, and doctor applications |
| Public catalog | `/info`, `/specialties`, `/services`, `/staff`, `/extra-services` | Business rules, verified doctors, and available services |
| Appointments | `/appointments` | Book, list, and cancel appointments |
| Doctor portal | `/doctor/profile`, `/doctor/services`, `/doctor/appointments` | Manage chambers, services, and the doctor's appointments |
| Admin portal | `/admin/stats`, `/admin/appointments`, `/admin/doctor-applications`, `/admin/extra-services` | Review applications, appointments, settings, services, and patient requests |

The full route definitions and validation rules are in `src/routes/`.

## Where to start when changing the API

- `src/server.js` starts Express, configures shared middleware, and mounts the API routes.
- `src/routes/` handles each API area. Start with `auth.js` for accounts, `doctor.js` for doctor profile and service management, or `admin.js` for admin actions.
- `src/middleware.js` contains shared request validation and error handling.
- `src/services/` holds reusable business logic. For example, `booking.js` handles appointment booking and `staff.js` handles doctor listings and profile data.
- `src/db.js` creates the database and applies startup migrations; `db/schema.sql` describes the tables.
- `tests/` contains API tests. For example, booking behavior is tested in `booking.test.js`.

Most API changes follow this path: a route validates a request, calls shared business logic or a database query, and returns JSON. Add or update a test for the behavior before relying on it.

## Tests

Run the backend tests with:

```bash
npm test
```

Tests use a separate MySQL database named `bookeasy_test` by default. Start MySQL before running them. If you override `TEST_DB_NAME`, point it only at a disposable test database, never at your development or production data.

## Production notes

- Set `NODE_ENV=production`, a strong `JWT_SECRET`, and production MySQL credentials.
- Keep `private-documents/` on private storage. The directory is ignored by Git because it can contain personal verification documents.
- Deploy the frontend separately or build it and configure `CLIENT_DIST` to its build directory so Express can serve the app.
- Place the API behind HTTPS and configure the frontend host to route `/api` requests to it.

## Project layout

```text
db/schema.sql       Database schema
src/routes/         Authentication, catalog, appointment, doctor, and admin routes
src/services/       Booking, staff, specialty, and commission logic
src/db.js           Database connection and initialization
src/config.js       Environment-based configuration
src/server.js       API startup
src/seed.js         Local admin and demo data seeding
tests/              Jest and Supertest API tests
```
