import React from 'react';
import ReactDOM from 'react-dom/client';
import axios from 'axios';
import posthog from 'posthog-js';
import './index.css';
import App from './App';

// Make API base configurable so the backend can run on non-5000 ports (e.g. 5001).
// If not set, CRA's proxy (client/package.json) still works locally — on Vercel
// this MUST be set or /api/* hits the static frontend (often 405 on POST).
// Strip trailing slash so paths don't become https://api.example.com//api/...
const serverUrl = (process.env.REACT_APP_SERVER_URL || '').replace(/\/$/, '');
if (serverUrl) {
  axios.defaults.baseURL = serverUrl;
}

const posthogToken = process.env.REACT_APP_POSTHOG_PROJECT_TOKEN;
const posthogHost = process.env.REACT_APP_POSTHOG_HOST;
if (posthogToken && posthogHost) {
  posthog.init(posthogToken, {
    api_host: posthogHost,
    defaults: '2025-05-24',
    // Autocapture uncaught errors (window.onerror / unhandledrejection) as $exception events.
    capture_exceptions: true,
    // Structured logs via posthog.logger only; console.* autocapture stays off so the app's
    // existing console output is not exported.
    logs: {
      serviceName: 'eid-al-fitr-client',
      environment: process.env.NODE_ENV,
    },
  });
} else if (process.env.NODE_ENV === 'development') {
  const missing = !posthogToken
    ? 'REACT_APP_POSTHOG_PROJECT_TOKEN'
    : 'REACT_APP_POSTHOG_HOST';
  throw new Error(
    `${missing} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missing} is configured`
  );
}

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
