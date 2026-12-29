import express, { type Express, type Request, Response, NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import { registerRoutes } from '../routes/index';
import { createSessionStore, installSessions } from '../lib/session';
import { apiRateLimiter } from '../services/apiRateLimiterService';
import { type Server } from 'http';

let testApp: Express | null = null;
let testServer: Server | null = null;

// Extend Express Request to include test mode flag
declare global {
  namespace Express {
    interface Request {
      isTestMode?: boolean;
    }
  }
}

export async function createTestApp(): Promise<Express> {
  if (testApp) {
    return testApp;
  }
  
  const app = express();

  app.disable('x-powered-by');

  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  // Mirrors server/index.ts so cookie-based paths (theme, device token) behave as in production.
  app.use(cookieParser());
  
  // Mark all requests as test mode - data created will be flagged as test data
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.isTestMode = true;
    next();
  });

  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });

  // The session set-up of server/index.ts, with its store: DATABASE_URL points
  // at the test database here, so sessions live in its PostgreSQL table.
  installSessions(app, {
    secret: 'test-secret-key',
    secure: false,
    store: createSessionStore(),
  });

  testServer = await registerRoutes(app);

  // Tests exercise the registration endpoint regardless of the deployment's
  // registration_enabled policy (prod ships with it disabled).
  const { storage } = await import('../storage');
  await storage.setSetting({ key: 'registration_enabled', value: true });

  // Disable rate limiting for tests
  apiRateLimiter.updateConfig({
    registration: { windowSeconds: 3600, maxRequests: 10000, enabled: false },
    passwordReset: { windowSeconds: 900, maxRequests: 10000, enabled: false },
    pollCreation: { windowSeconds: 60, maxRequests: 10000, enabled: false },
    voting: { windowSeconds: 10, maxRequests: 10000, enabled: false },
    email: { windowSeconds: 60, maxRequests: 10000, enabled: false },
    apiGeneral: { windowSeconds: 60, maxRequests: 10000, enabled: false },
  });

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || 'Internal Server Error';
    res.status(status).json({ message });
  });

  testApp = app;
  return app;
}

export async function closeTestApp(): Promise<void> {
  if (testServer) {
    await new Promise<void>((resolve) => {
      testServer!.close(() => resolve());
    });
    testServer = null;
  }
  testApp = null;
}

export function getTestApp(): Express | null {
  return testApp;
}

export function getTestServer(): Server | null {
  return testServer;
}
