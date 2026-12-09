// Thin Windows-safe bootstrap for DaMail Desktop Standalone Mode.
// Because non-console Windows child processes (CREATE_NO_WINDOW) cannot reliably receive
// POSIX SIGINT/SIGTERM, the Rust parent communicates graceful shutdown by writing "SHUTDOWN\n"
// or closing stdin, which triggers SIGINT so upstream server/dist/index.js runs its full
// graceful shutdown (HTTP close, syncEngine.stopAll, closeImapWriters, pool.end).

let shuttingDown = false;

function triggerGracefulShutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[standalone-bootstrap] graceful shutdown requested (${reason})`);
  const forceExit = setTimeout(() => {
    console.warn('[standalone-bootstrap] graceful shutdown timed out; forcing exit');
    process.exit(0);
  }, 14000);
  forceExit.unref();
  try {
    process.emit('SIGINT');
  } catch (err) {
    console.error('[standalone-bootstrap] failed to emit SIGINT:', err);
    process.exit(0);
  }
}

if (process.stdin) {
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  let buffer = '';
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.includes('SHUTDOWN') || buffer.includes('\x03')) {
      triggerGracefulShutdown('stdin-command');
      buffer = '';
      return;
    }
    if (buffer.length > 256) {
      buffer = buffer.slice(-64);
    }
  });
  process.stdin.on('end', () => triggerGracefulShutdown('stdin-eof'));
  process.stdin.on('close', () => triggerGracefulShutdown('stdin-close'));
  process.stdin.on('error', () => triggerGracefulShutdown('stdin-error'));
}

try {
  await import('./server/index.js');
} catch (err) {
  console.error('[standalone-bootstrap] fatal startup error:', err);
  process.exit(1);
}
