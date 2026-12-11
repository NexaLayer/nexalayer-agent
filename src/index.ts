import { startExitObservation } from './modules/session/exit-observation';
import { buildApp, prisma } from './app';
import { env } from './config/env';
import { startTrialClaimMonitor } from './modules/account/trial-monitor.service';
import { warmProductCache } from './modules/product/product.service';
import { startStatusMonitor } from './modules/support/status.service';
import { startUpstreamCleanupWorker } from './modules/session/upstream-cleanup.service';

async function main() {
  const app = await buildApp();

  try {
    await prisma.$connect();
    app.log.info('Database connected');

    void warmProductCache().catch((error) => {
      app.log.warn(
        { err: error },
        'Product cache warm-up failed'
      );
    });

    const stopTrialClaimMonitor = startTrialClaimMonitor(app.log);
    const stopStatusMonitor = startStatusMonitor(app.log);
    const stopUpstreamCleanup = startUpstreamCleanupWorker(app.log);
    const stopExitObservation = startExitObservation(app.log);
    app.addHook('onClose', async () => {
      stopTrialClaimMonitor();
      stopStatusMonitor();
      stopUpstreamCleanup();
      stopExitObservation();
    });

    await app.listen({
      port: env.PORT,
      host: '0.0.0.0',
    });
    app.log.info(
      `Agent Layer running on port ${env.PORT}`
    );
  } catch (err) {
    app.log.fatal(err, 'Failed to start server');
    process.exit(1);
  }

  const shutdown = async () => {
    app.log.info('Shutting down...');
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
