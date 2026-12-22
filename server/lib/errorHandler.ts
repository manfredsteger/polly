import type { Request, Response, NextFunction } from 'express';
import { AppError, normalizeError } from './errors';
import { logger } from './logger';
import { loggedPath } from './requestLog';

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

const ROUTE_NOT_FOUND = 'ROUTE_NOT_FOUND';

function routeNotFoundText(method: string, path: string): string {
  return `Route ${method} ${path} nicht gefunden`;
}

export function errorHandler(
  err: Error | AppError,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const appError = normalizeError(err);
  
  // The path is written as the request log writes it (server/lib/requestLog.ts):
  // the pattern of the route, never a token of a poll or of an edit link.
  const path = loggedPath(`${req.baseUrl}${req.path}`, req.route?.path);
  const logData: Record<string, unknown> = {
    method: req.method,
    path,
    statusCode: appError.statusCode,
    errorCode: appError.code,
    userId: req.session?.userId,
    ip: getClientIp(req),
  };
  // The text for an unknown route names the path as it came. The client gets
  // that text back; the log gets the same sentence with the masked path.
  const loggedMessage = appError.code === ROUTE_NOT_FOUND ? routeNotFoundText(req.method, path) : appError.message;

  if (!appError.isOperational) {
    logData.stack = err.stack;
    logger.error('ERROR', loggedMessage, logData);
  } else {
    logger.warn('ERROR', loggedMessage, logData);
  }
  
  const responseBody: Record<string, unknown> = {
    error: appError.message,
    code: appError.code,
    errorCode: appError.code,
  };
  
  if (appError.details) {
    responseBody.details = appError.details;
  }
  
  if (process.env.NODE_ENV === 'development' && !appError.isOperational) {
    responseBody.stack = err.stack;
  }
  
  res.status(appError.statusCode).json(responseBody);
}

export function asyncHandler<T>(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<T>
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  const error = new AppError(
    routeNotFoundText(req.method, req.path),
    404,
    ROUTE_NOT_FOUND,
    true
  );
  next(error);
}
