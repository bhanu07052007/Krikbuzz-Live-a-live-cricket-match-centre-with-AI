import { Router } from 'express';
import { askTheMatch } from '../controllers/askController.js';

const router = Router({ mergeParams: true });

/**
 * Ask the Match AI Assistant endpoint.
 * POST /api/matches/:id/ask
 */
router.post('/:id/ask', askTheMatch);

export default router;
