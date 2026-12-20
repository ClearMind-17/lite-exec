// Defense in depth for the process running the local deterministic adapter.
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const [target, host] = Array.isArray(args[0]) ? args[0] : args
  const address =
    typeof target === 'object'
      ? target.path
        ? ''
        : (target.host ?? 'localhost')
      : typeof target === 'number' && typeof host !== 'string'
        ? 'localhost'
        : host
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(address))
    throw new Error('Remote network disabled in DSH regression')
  return connect.apply(this, args)
}
syncBuiltinESMExports()
