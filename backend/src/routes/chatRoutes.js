import { Router } from 'express';
import { getMatchChat, postMatchChat } from '../controllers/chatController.js';
import { protect } from '../middleware/authMiddleware.js';

const router = Router({ mergeParams: true });

router.get('/:id/chat', getMatchChat);
router.post('/:id/chat', protect, postMatchChat);

export default router;
