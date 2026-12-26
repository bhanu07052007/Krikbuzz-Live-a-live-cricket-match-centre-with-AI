import { Router } from 'express';
import { listMatches, getMatchBalls, simulateBall } from '../controllers/matchController.js';
import { protect, authorize } from '../middleware/authMiddleware.js';

const router = Router();

/**
 * Competition REST endpoints.
 *
 * GET  /api/matches
 * GET  /api/matches/:id/balls?since=<seq>
 * POST /api/matches/:id/simulate (admin only)
 */
router.get('/', listMatches);
router.get('/:id/balls', getMatchBalls);
router.post('/:id/simulate', protect, authorize('admin'), simulateBall);

export default router;
