const otelReady =
  process.env.NODE_ENV === 'test'
    ? Promise.resolve()
    : import('@vercel/otel')
        .then(({ registerOTel }) => {
          registerOTel({
            serviceName: process.env.VERCEL_PROJECT_NAME || 'eid-rag-server',
          });
        })
        .catch((err) => {
          console.error('Failed to register @vercel/otel:', err);
        });

module.exports = { otelReady };
