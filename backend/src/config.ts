// src/config.ts
// Single source of truth for runtime configuration. Fail fast instead of
// silently running production with a demo secret.

export interface AppConfig {
  jwtSecret:      string;
  port:           number;
  allowedOrigins: string[];
  isProduction:   boolean;
}

const WEAK_SECRETS = new Set([
  "change-me-min-32-chars-random-string",
  "production_ready_secret_key_999",
  "secret",
  "password",
  "local-res-dev-secret",
]);

let cached: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (cached) return cached;

  const jwtSecret = (process.env.JWT_SECRET ?? "").trim();
  if (jwtSecret.length < 32) {
    throw new Error(
      "FATAL: JWT_SECRET must be set to at least 32 characters. " +
      "Generate one with: openssl rand -hex 32",
    );
  }
  if (WEAK_SECRETS.has(jwtSecret)) {
    throw new Error(
      "FATAL: JWT_SECRET uses a known/demo value. Rotate it before starting.",
    );
  }

  const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:4000",
    "http://127.0.0.1:4000",
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
  ].join(","))
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

  cached = {
    jwtSecret,
    port: Number(process.env.PORT ?? 4000),
    allowedOrigins,
    isProduction: (process.env.NODE_ENV ?? "development") === "production",
  };
  return cached;
}

export function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return true; // native apps / curl send no Origin
  const { allowedOrigins } = getConfig();
  if (allowedOrigins.includes("*")) return true;
  return allowedOrigins.includes(origin);
}
