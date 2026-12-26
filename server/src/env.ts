// Loads server/.env if present (Node 20.12+). Must be the first import in the entry point.
try { process.loadEnvFile(".env"); } catch { /* no .env: rely on real environment variables */ }
