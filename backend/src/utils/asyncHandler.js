/**
 * Wraps an async Express route handler/controller and forwards any
 * rejected promise or thrown error to Express's centralized error handler.
 */
export const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};
