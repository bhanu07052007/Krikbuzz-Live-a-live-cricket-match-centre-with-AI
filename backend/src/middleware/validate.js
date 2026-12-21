import { validationResult } from 'express-validator';
import { ApiError } from './errorHandler.js';

/**
 * Checks express-validator results and forwards a structured 400 ApiError
 * when any validation rule fails.
 */
export function validateRequest(req, res, next) {
  const result = validationResult(req);

  if (!result.isEmpty()) {
    const details = result.array().map((err) => ({
      field: err.path,
      message: err.msg,
    }));

    return next(new ApiError(400, details[0].message, details));
  }

  next();
}
