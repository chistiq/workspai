/** Close a measurement window while the measured worker is still alive. */
const END = 'workspai.rss-window.end.v1';
const ACK = 'workspai.rss-window.ack.v1';

export function attachMeasurementEnd(child, label, finish) {
  let completed = false;
  child.on('message', (message) => {
    if (
      completed ||
      !message ||
      message.type !== END ||
      message.pid !== child.pid ||
      message.label !== label
    )
      return;
    finish(); // Includes a final live RSS observation before acknowledging exit.
    completed = true;
    child.send({ type: ACK, pid: child.pid, label });
  });
  return () => completed;
}

export function waitForMeasurementEndAck(label, worker = process, timeoutMs = 10000) {
  if (!worker.send || !worker.connected)
    return Promise.reject(new Error('rss-window-ipc-required'));
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('disconnect', onDisconnect);
    };
    const onMessage = (message) => {
      if (!message || message.type !== ACK || message.pid !== worker.pid || message.label !== label)
        return;
      cleanup();
      resolve();
    };
    const onDisconnect = () => {
      cleanup();
      reject(new Error('rss-window-disconnected'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('rss-window-ack-timeout'));
    }, timeoutMs);
    worker.on('message', onMessage);
    worker.on('disconnect', onDisconnect);
    worker.send({ type: END, pid: worker.pid, label }, (error) => {
      if (error) {
        cleanup();
        reject(error);
      }
    });
  });
}
