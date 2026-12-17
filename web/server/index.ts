import http from 'node:http';
import { createApp } from './app.js';
import { loadWebConfig } from './config.js';
import { log } from './logging.js';
import { readIndex } from './static.js';

const cfg = (() => {
  try {
    return loadWebConfig(process.env);
  } catch (e) {
    log.error((e as Error).message);
    process.exit(1);
  }
})();

void readIndex(cfg.webDist).then((index) => {
  if (!index) log.error('web app not built: /ui will answer 503', { webDist: cfg.webDist });
});

http.createServer(createApp(cfg)).listen(cfg.port, () => {
  log.info('second-brain-web listening', { port: cfg.port, runner: Boolean(cfg.runnerUrl) });
});
