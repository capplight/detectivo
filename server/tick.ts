import { tickHandler } from './http.ts';
import { getBot } from './runtime.ts';

export default tickHandler({ secret: process.env.CRON_SECRET, run: async () => (await getBot()).tickAll() });
