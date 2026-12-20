import { FastifyInstance } from 'fastify';
import {
  handleGetBalance,
  handleGetPricing,
  handleRecharge,
  handleUsdtRecharge,
  handleUsdcRecharge,
  handleRechargeStatus,
  handleGetTransactions,
} from './billing.controller';
import { authGuard, rejectDemoMutation } from '../../middleware/auth.middleware';
import {
  idempotencyGuard,
} from '../../middleware/idempotency';

export async function billingRoutes(
  app: FastifyInstance
): Promise<void> {
  app.addHook('preHandler', authGuard);

  app.get('/balance', handleGetBalance);
  app.get('/pricing', handleGetPricing);
  app.post(
    '/recharge',
    { preHandler: [rejectDemoMutation, idempotencyGuard] },
    handleRecharge
  );
  app.post(
    '/recharge/usdt',
    { preHandler: [rejectDemoMutation, idempotencyGuard] },
    handleUsdtRecharge
  );
  app.post(
    '/recharge/usdc',
    { preHandler: [rejectDemoMutation, idempotencyGuard] },
    handleUsdcRecharge
  );
  app.get(
    '/recharge/:order_id/status',
    handleRechargeStatus
  );
  app.get('/transactions', handleGetTransactions);
}
