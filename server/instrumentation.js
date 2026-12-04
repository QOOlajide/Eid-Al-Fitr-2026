const { registerOTel } = require('@vercel/otel');

if (process.env.NODE_ENV !== 'test') {
  registerOTel({
    serviceName: process.env.VERCEL_PROJECT_NAME || 'eid-rag-server',
  });
}
