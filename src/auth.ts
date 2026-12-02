import { betterAuth } from "better-auth";
import { emailOTP } from "better-auth/plugins/email-otp";

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  APP_URL: string;
  BETTER_AUTH_SECRET?: string;
  LOCAL_EMAIL_LOG?: string;
  EMAIL?: SendEmail;
  MAIL_FROM?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_PRICE_ID?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  FACTORY_OWNER_EMAIL?: string;
  FACTORY_INSTANCE?: string;
  FACTORY_RUNNER_TOKEN?: string;
}

export function appOrigin(env: Env) {
  const url = new URL(env.APP_URL);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) {
    return url.origin;
  }
  throw new Error("APP_URL must use HTTPS outside local development");
}

export function createAuth(env: Env) {
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("Configure a random BETTER_AUTH_SECRET of at least 32 characters");
  }
  const origin = appOrigin(env);
  return betterAuth({
    appName: "Workspace",
    baseURL: origin,
    secret: env.BETTER_AUTH_SECRET,
    database: env.DB,
    trustedOrigins: [origin],
    rateLimit: { enabled: true, storage: "database", window: 60, max: 60 },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    plugins: [
      emailOTP({
        expiresIn: 300,
        allowedAttempts: 3,
        storeOTP: "hashed",
        async sendVerificationOTP({ email, otp, type }) {
          if (type !== "sign-in") throw new Error("Only sign-in codes are enabled");
          const host = new URL(origin).hostname;
          if (env.LOCAL_EMAIL_LOG === "true" && ["localhost", "127.0.0.1", "[::1]"].includes(host)) {
            console.info(`[local email] ${email}: ${otp}`);
            return;
          }
          if (!env.EMAIL || !env.MAIL_FROM) {
            throw new Error("Configure the EMAIL binding and MAIL_FROM");
          }
          await env.EMAIL.send({
            from: env.MAIL_FROM,
            to: email,
            subject: "Your Workspace sign-in code",
            text: `Your sign-in code is ${otp}. It expires in five minutes.`,
          });
        },
      }),
    ],
  });
}
