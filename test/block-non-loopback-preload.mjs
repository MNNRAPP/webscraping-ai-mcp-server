// Test harness only. The child process under test still uses the real HTTP
// stack. Connections to the loopback proxy are left alone so a working-directory
// proxy can be observed. Any other destination is refused inside this process
// so a fixed build does not contact the vendor.
import net from 'node:net';

const originalConnect = net.Socket.prototype.connect;

function hostOf(options, rest) {
  if (typeof options === 'number') {
    return rest[0];
  }
  if (typeof options === 'object' && options !== null) {
    return options.host || options.hostname;
  }
  return undefined;
}

function isLoopback(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

net.Socket.prototype.connect = function connect(options, ...rest) {
  const host = hostOf(options, rest);
  if (host && !isLoopback(host)) {
    const error = new Error(
      `test harness refused a non-loopback connection to ${host}`
    );
    error.code = 'ECONNREFUSED';
    process.nextTick(() => {
      this.emit('error', error);
    });
    return this;
  }
  return originalConnect.call(this, options, ...rest);
};
