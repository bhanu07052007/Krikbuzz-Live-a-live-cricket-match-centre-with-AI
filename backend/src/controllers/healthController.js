/**
 * @route   GET /api/health
 * @desc    Liveness check endpoint
 * @access  Public
 */
export function getHealth(req, res) {
  res.status(200).json({ status: 'ok' });
}
