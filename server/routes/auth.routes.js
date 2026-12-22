import { Router } from 'express';
import { body } from 'express-validator';
import { register, login, getMe, getAuthConfig } from '../controllers/auth.controller.js';
import { protect } from '../middleware/auth.middleware.js';
import { authLimiter } from '../middleware/rateLimit.middleware.js';
import { newPasswordRule } from '../utils/password.js';

const router = Router();

router.get('/config', getAuthConfig);

router.post(
  '/register',
  authLimiter,
  [
    body('name').isString().trim().notEmpty().withMessage('Name is required'),
    body('email').isString().trim().toLowerCase().isEmail().withMessage('Valid email is required'),
    // At most 72 bytes, bcrypt's limit (utils/password.js).
    newPasswordRule('password', 'Password'),
  ],
  register
);

router.post(
  '/login',
  authLimiter,
  [
    body('email').isString().trim().toLowerCase().isEmail().withMessage('Valid email is required'),
    body('password').isString().notEmpty().withMessage('Password is required'),
  ],
  login
);

router.get('/me', protect, getMe);

export default router;
