/** 代理地址的端口是协议默认端口时，URL.port 为空，要按协议补上 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:1/damail_test';
process.env.MASTER_KEY ??= '00'.repeat(32);

test('默认端口、自定义端口和 IPv6 代理地址', async () => {
  const { proxyEndpoint, proxyUrl } = await import('../src/services/proxy.js');
  const at = (protocol: 'http' | 'https' | 'socks4' | 'socks5', host: string, port: number) => {
    const e = proxyEndpoint(proxyUrl({ protocol, host, port, username: null, passwordEnc: null }));
    return [e.protocol, e.host, e.port];
  };
  for (const protocol of ['http', 'https', 'socks4', 'socks5'] as const)
    for (const port of [80, 443, 1080, 8443])
      for (const host of ['proxy.example.com', '192.0.2.1', '2001:db8::1']) assert.deepEqual(at(protocol, host, port), [protocol, host, port]);
  assert.equal(proxyEndpoint('socks5://proxy.example.com').port, 1080);
});
