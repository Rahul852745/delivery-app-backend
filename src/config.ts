export const config = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL || null,
  dataDir: process.env.DATA_DIR ?? './data',
  /** Demo login codes, demo payments and a simulated rider. Never on in production. */
  demo: process.env.NODE_ENV !== 'production',
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,
  /** How long unpaid orders keep their stock. */
  paymentHoldSeconds: 600,
};
