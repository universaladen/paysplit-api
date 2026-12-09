import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDeps } from './container.js';
import { jobHandlers } from './core/handlers.js';
import { JobWorker } from './core/jobs.js';
import { schedulerTick } from './core/scheduler.js';

async function main() {
  const config = loadConfig();
  const bootLog = {
    info: (o: object, m?: string) => console.log(JSON.stringify({ level: 'info', msg: m, ...o })),
    warn: (o: object, m?: string) => console.warn(JSON.stringify({ level: 'warn', msg: m, ...o })),
    error: (o: object, m?: string) => console.error(JSON.stringify({ level: 'error', msg: m, ...o })),
  };
  const deps = createDeps(config, bootLog);
  const worker = config.RUN_WORKER ? new JobWorker(deps.db, jobHandlers(deps), bootLog) : null;
  if (worker) deps.kickWorker = () => worker.kick();

  const app = await buildApp(deps, worker);
  deps.log = { info: (o, m) => app.log.info(o, m), warn: (o, m) => app.log.warn(o, m), error: (o, m) => app.log.error(o, m) };

  await app.listen({ port: config.PORT, host: '0.0.0.0' });

  let tickTimer: NodeJS.Timeout | null = null;
  if (worker) {
    worker.start(2000);
    const tick = () => schedulerTick(deps, worker).catch((err) => app.log.error({ err }, 'scheduler tick failed'));
    void tick(); // catch up on anything missed while asleep
    tickTimer = setInterval(tick, 60_000);
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    worker?.stop();
    if (tickTimer) clearInterval(tickTimer);
    await app.close();
    await deps.db.$disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
