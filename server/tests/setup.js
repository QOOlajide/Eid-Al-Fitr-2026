// Test setup file — runs before every Jest test file.
// Sets safe test env defaults without requiring Postgres for unit tests.
// DB integration tests (auth.test.js, rag.test.js) manage sequelize.sync/close themselves.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret';
process.env.DB_NAME = 'eid_website_test';
