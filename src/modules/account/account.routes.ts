import { FastifyInstance } from 'fastify';
import {
  handleRegister,
  handleGetInfo,
  handleRequestApiKey,
  handleTrialPreview,
  handleRequestEmailLoginCode,
  handleVerifyEmailLoginCode,
  handleRegenerateApiKey,
  handleEmailPasswordLogin,
  handleSetEmailPassword,
  handleGetBudget,
  handleUpdateBudget,
  handleGetUsageAlerts,
} from './account.controller';
import { authGuard, rejectDemoMutation } from '../../middleware/auth.middleware';
import { idempotencyGuard } from '../../middleware/idempotency';

export async function accountRoutes(
  app: FastifyInstance
): Promise<void> {
  app.post('/trial-preview', {
    bodyLimit: 1024,
    config: {
      rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: request => request.ip },
    },
  }, handleTrialPreview);
  app.post('/request-api-key', handleRequestApiKey);
  app.post('/register', handleRegister);
  app.post('/login/email/request-code', handleRequestEmailLoginCode);
  app.post('/login/email/verify', handleVerifyEmailLoginCode);
  app.post('/login/password', handleEmailPasswordLogin);

  app.get(
    '/info',
    { preHandler: [authGuard] },
    handleGetInfo
  );
  app.post('/api-key/regenerate', { preHandler: [authGuard, rejectDemoMutation] }, handleRegenerateApiKey);
  app.post('/password', { preHandler: [authGuard, rejectDemoMutation] }, handleSetEmailPassword);
  app.get('/budget', { preHandler: [authGuard] }, handleGetBudget);
  app.put('/budget', { preHandler: [authGuard, rejectDemoMutation, idempotencyGuard] }, handleUpdateBudget);
  app.get('/usage-alerts', { preHandler: [authGuard] }, handleGetUsageAlerts);
}
