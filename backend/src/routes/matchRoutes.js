import { Router } from 'express';
import { listMatches, getMatchBalls } from '../controllers/matchController.js';

const router = Router();

/**
 * Competition REST endpoints (public read access for live scoreboard).
 *
 * GET /api/matches
 * GET /api/matches/:id/balls?since=<seq>
 */
router.get('/', listMatches);
router.get('/:id/balls', getMatchBalls);

export default router;
