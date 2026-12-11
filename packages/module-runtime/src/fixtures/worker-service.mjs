const active = new Map();
let shuttingDown = false;

function respond(message) {
  if (typeof process.send !== 'function') return;
  process.send(message, () => {
    if (message.id) active.delete(message.id);
    if (shuttingDown && active.size === 0 && process.connected) process.disconnect();
  });
}

function resultFor(request) {
  return {
    type: 'result',
    result: {
      id: request.id,
      snapshot: request.snapshot,
      model: request.model,
      modelVersion: request.modelVersion,
      moduleVersion: request.moduleVersion,
      output: { pid: process.pid, task: request.task, input: request.input },
    },
  };
}

// 'term-reply' jobs are answered successfully when the supervisor decides to terminate the process, then the process lingers.
process.on('SIGTERM', () => {
  for (const running of active.values()) {
    if (running.request.task === 'term-reply') respond(resultFor(running.request));
  }
});

process.send?.({ type: 'ready' });
process.on('message', message => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'shutdown') {
    shuttingDown = true;
    if (active.size === 0 && process.connected) process.disconnect();
    return;
  }
  if (message.type === 'cancel' && typeof message.id === 'string') {
    const running = active.get(message.id);
    if (running && running.request.task !== 'stubborn') {
      clearTimeout(running.timer);
      const request = running.request;
      respond({
        type: 'error',
        id: request.id,
        snapshot: request.snapshot,
        error: { code: 'job_cancelled', message: 'cancelled in worker service', retryable: false },
      });
    }
    return;
  }
  if (message.type !== 'job' || !message.request || typeof message.request.id !== 'string') return;
  const request = message.request;
  const running = { request, timer: undefined };
  active.set(request.id, running);
  if (request.task === 'hold' || request.task === 'stubborn' || request.task === 'term-reply') {
    running.timer = setTimeout(() => {
      respond({
        type: 'result',
        result: {
          id: request.id,
          snapshot: request.snapshot,
          model: request.model,
          modelVersion: request.modelVersion,
          moduleVersion: request.moduleVersion,
          output: { pid: process.pid, task: request.task, input: request.input },
        },
      });
    }, 30_000);
    return;
  }
  // 'linger' keeps the process alive after its IPC channel closes.
  if (request.task === 'linger') setInterval(() => {}, 1_000);
  const output = { pid: process.pid, task: request.task, input: request.input };
  respond({
    type: 'result',
    result: {
      id: request.id,
      snapshot: request.snapshot,
      model: request.model,
      modelVersion: request.modelVersion,
      moduleVersion: request.moduleVersion,
      output,
    },
  });
});
