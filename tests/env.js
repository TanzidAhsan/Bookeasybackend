// Runs before tests: use a separate database so real data is never touched.
process.env.NODE_ENV = 'test';
process.env.DB_NAME = process.env.TEST_DB_NAME || 'bookeasy_test';
process.env.JWT_SECRET = 'test-secret';
