// Task 11 follow-up (Dolly, 2026-12): single source for the PayPal REST
// API base URL so we can switch between sandbox and live by flipping one
// env var instead of search-and-replacing hard-coded URLs across every
// caller.
//
// Default: sandbox — same as the hard-coded value this is replacing, so
// absence of the env var keeps existing behaviour exactly.
// Live: set PAYPAL_API_BASE_URL=https://api-m.paypal.com on DO App
// Platform for the backend component.
//
// Validation: strip any trailing slash so callers can confidently compose
// paths with a leading slash (e.g. `${PAYPAL_API_BASE}/v2/checkout/orders`).
const RAW = (process.env.PAYPAL_API_BASE_URL || "https://api-m.sandbox.paypal.com").trim();

export const PAYPAL_API_BASE = RAW.replace(/\/+$/, "");
