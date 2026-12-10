import { type Server } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

import express, {
  type Express,
  type Request,
  Response,
  NextFunction,
} from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";

import { pool } from "./db";
import { registerRoutes } from "./routes";
import { createMonthlyReminderScheduler, runMonthlyReminderScheduler } from "./monthly-reminders";

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

export const app = express();

// Serverless Containers can be cold-started after the scheduled hour. Check on
// the first request in each minute so a reminder is still sent after wake-up.
let lastMonthlyReminderCheck = 0;
function triggerMonthlyReminderCheck() {
  const now = Date.now();
  if (now - lastMonthlyReminderCheck < 60_000) return;
  lastMonthlyReminderCheck = now;
  void runMonthlyReminderScheduler().catch((error) => {
    console.error("[MONTHLY-REMINDER] Request-triggered check failed:", error);
  });
}
app.use((_req, _res, next) => {
  triggerMonthlyReminderCheck();
  next();
});
declare module 'http' {
  interface IncomingMessage {
    rawBody: unknown
  }
}
app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: false }));

// Railway terminates TLS at its proxy before forwarding requests to the app.
app.set("trust proxy", true);
app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

// Session middleware
const PostgresSessionStore = connectPgSimple(session);
export const sessionStore = new PostgresSessionStore({
  pool,
  tableName: "trip_planner_sessions",
  createTableIfMissing: true,
});

// Create the session table before the first request. This is important for
// Yandex Managed PostgreSQL, where the store's lazy table creation can race
// with the first OAuth session write or fail without a useful request error.
async function ensureSessionStoreTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS trip_planner_sessions (
      sid varchar(255) NOT NULL PRIMARY KEY,
      sess json NOT NULL,
      expire timestamp(6) NOT NULL
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS trip_planner_sessions_expire_idx
    ON trip_planner_sessions (expire)
  `);
}
const sessionSecret = process.env.SESSION_SECRET || (process.env.NODE_ENV === "production" ? undefined : "dev-secret-key");
if (!sessionSecret || (process.env.NODE_ENV === "production" && sessionSecret.length < 32)) {
  throw new Error("SESSION_SECRET must be configured with at least 32 characters in production");
}

app.use(session({
  secret: sessionSecret,
  proxy: process.env.NODE_ENV === "production",
  resave: false,
  saveUninitialized: false,
  store: sessionStore,
  name: "connect.sid",
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    // The OAuth callback is a top-level GET back to this site. Lax keeps the
    // session cookie available during that return without relying on
    // cross-site cookie exceptions in the browser.
    sameSite: "lax",
    maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
    httpOnly: true,
    path: "/",
  },
}));

// Serverless containers may lose the PostgreSQL session between requests.
const fallbackAuthCookie = "trip_planner_auth";
const authSigningSecret = sessionSecret as string;
function signFallbackAuth(userId: string, email?: string): string {
  const payload = Buffer.from(JSON.stringify({ id: userId, email: email?.trim().toLowerCase() || undefined }), "utf8").toString("base64url");
  const signature = createHmac("sha256", authSigningSecret).update(payload).digest("base64url");
  return payload + "." + signature;
}
function verifyFallbackAuth(value: string): { id: string; email?: string } | undefined {
  const parts = value.split(".");
  const payload = parts[0]; const signature = parts[1];
  if (!payload || !signature) return undefined;
  const expected = createHmac("sha256", authSigningSecret).update(payload).digest("base64url");
  const actual = Buffer.from(signature); const expectedBuffer = Buffer.from(expected);
  if (actual.length !== expectedBuffer.length || !timingSafeEqual(actual, expectedBuffer)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return parsed?.id ? { id: String(parsed.id), email: typeof parsed.email === "string" ? parsed.email : undefined } : undefined;
  } catch { return undefined; }
}
function getCookie(header: string | undefined, name: string): string | undefined {
  return header?.split(";").map((part) => part.trim()).find((part) => part.startsWith(name + "="))?.slice(name.length + 1);
}
function setFallbackAuthCookie(res: Response, userId: string, email?: string) {
  const value = encodeURIComponent(signFallbackAuth(userId, email));
  res.setHeader("Set-Cookie", fallbackAuthCookie + "=" + value + "; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax");
}
function clearFallbackAuthCookie(res: Response) {
  res.setHeader("Set-Cookie", fallbackAuthCookie + "=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax");
}
app.use((req: Request, res: Response, next: NextFunction) => {
  if (!req.session.userId) {
    const value = getCookie(req.headers.cookie, fallbackAuthCookie);
    const auth = value ? verifyFallbackAuth(decodeURIComponent(value)) : undefined;
    if (auth) { req.session.userId = auth.id; req.session.userEmail = auth.email; }
  }
  res.locals.setFallbackAuthCookie = setFallbackAuthCookie;
  res.locals.clearFallbackAuthCookie = clearFallbackAuthCookie;
  next();
});

// Type augmentation for session user
declare module 'express-session' {
  interface SessionData {
    userId: string;
    userEmail?: string;
    loginSessionId?: string;
    oidcState?: string;
    oidcNonce?: string;
    oidcCodeVerifier?: string;
    oidcReturnTo?: string;
  }
}

// Supports the local preview environment without weakening production sessions.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (process.env.NODE_ENV === "production") return next();
  const sessionId = req.headers['x-session-id'] as string;
  if (sessionId && !req.session.userId) {
    sessionStore.get(sessionId, (err, session) => {
      if (!err && session && (session as any).userId) {
        req.session.userId = (session as any).userId;
        // Re-save the stored session so future lookups keep finding it
        sessionStore.set(sessionId, session, (setErr) => {
          if (setErr) console.error('[SESSION] Error re-saving:', setErr);
          next();
        });
      } else {
        next();
      }
    });
  } else {
    next();
  }
});

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      log(`${req.method} ${path} ${res.statusCode} in ${duration}ms`);
    }
  });

  next();
});

export default async function runApp(
  setup: (app: Express, server: Server) => Promise<void>,
) {
  await ensureSessionStoreTable();
  const server = await registerRoutes(app);

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = status >= 500 ? "Internal Server Error" : (err.message || "Request failed");
    if (status >= 500) console.error("[ERROR] Unhandled request error", err);
    res.status(status).json({ message });
  });

  // importantly run the final setup after setting up all the other routes so
  // the catch-all route doesn't interfere with the other routes
  await setup(app, server);

  const port = parseInt(process.env.PORT || "5000", 10);

  server.listen(
    {
      port,
      host: "0.0.0.0",
    },
    () => {
      log(`serving on port ${port}`);
      createMonthlyReminderScheduler();
    },
  );
}
