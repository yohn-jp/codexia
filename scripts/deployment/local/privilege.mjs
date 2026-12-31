import fs from 'node:fs';
import { promisify } from 'node:util';

const read = promisify(fs.read);
const stages = Object.freeze({ bootstrap: 'B', connector: 'C' });
const failure = message => Object.assign(new Error(message), { code: 'R4_PRIVILEGE_LEASE' });

/** One request byte to the root parent; true only when it answered that the privileged step was done or granted. */
export async function exchange(request) {
  const requestFd = Number(process.env.CODEXIA_LEASE_REQUEST_FD);
  const responseFd = Number(process.env.CODEXIA_LEASE_RESPONSE_FD);
  if (![requestFd, responseFd].every(fd => Number.isSafeInteger(fd) && fd >= 3) || requestFd === responseFd) {
    throw failure('R4 の特権処理は運用者から sudo codexia-bootstrap run で開始する');
  }
  const response = Buffer.alloc(1);
  fs.writeSync(requestFd, request);
  const { bytesRead } = await read(responseFd, response, 0, 1, null);
  if (bytesRead !== 1) throw failure('一時 sudo の応答が不明');
  return response.toString() === 'Y';
}

/** Only approved R4 host/bootstrap and connector work request a lease; never the plan, Cloudflare, or ordinary deployment. */
export async function withStagePrivilege(stage, operation, { request = exchange, assertRunning = () => {} } = {}) {
  if (!Object.hasOwn(stages, stage)) return operation();
  assertRunning();
  if (!(await request(stages[stage]))) throw failure('一時 sudo が承認されなかった');
  try {
    assertRunning();
    return await operation();
  } finally {
    // biome-ignore lint/correctness/noUnsafeFinally: Unconfirmed lease removal takes precedence over every operation result.
    if (!(await request('R'))) throw failure('一時 sudo の撤去または期限内の完了を確認できない');
  }
}
