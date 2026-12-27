import { createApp } from './app';
import { migrate } from './db';
import { startWorker } from './dispatch';
import { config } from './config';

(async () => {
  await migrate();
  const role = process.env.ROLE ?? 'all'; // all | api | worker
  if (role !== 'api') startWorker();
  if (role !== 'worker') createApp().listen(config.port, () => console.log(`listening on ${config.port}`));
})().catch((e) => { console.error(e); process.exit(1); });
