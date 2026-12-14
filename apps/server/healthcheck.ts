import {request} from 'node:http';

const check = request({hostname: '127.0.0.1', port: Number(process.env.QUICKHOST_PORT ?? 8080),
  path: '/healthz', timeout: 2500, headers: {Host: (process.env.QUICKHOST_BASE_DOMAIN ?? 'localhost').toLowerCase().replace(/\.$/, '')}}, reply => {
  reply.resume();
  process.exitCode = reply.statusCode === 200 ? 0 : 1;
});
check.once('timeout', () => check.destroy(new Error('Health check timed out.')));
check.once('error', () => { process.exitCode = 1; });
check.end();
