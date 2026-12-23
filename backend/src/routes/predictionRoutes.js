import { Router } from 'express';
import {
  getMatchPrediction,
  submitUserPrediction,
  getMyPrediction,
  settlePredictions,
} from '../controllers/predictionController.js';
import { protect, authorize } from '../middleware/authMiddleware.js';

const router = Router({ mergeParams: true });

router.get('/:id/prediction', getMatchPrediction);
router.get('/:id/predictions/me', protect, getMyPrediction);
router.post('/:id/predictions/user', protect, submitUserPrediction);
router.post('/:id/predictions/settle', protect, authorize('admin'), settlePredictions);

export default router;
