import { isExecutionFailure } from './guard.js';

const keyOf = (method, params) => JSON.stringify([method, params]);

/** Wrap an RPC client and keep every answer. The endpoint URL is never part of a record. */
export function recorder(rpc) {
  const records = new Map();
  // The first answer wins, so one `latest` block stands for the whole recorded run.
  const keep = (method, params, answer) => {
    const key = keyOf(method, params);
    if (!records.has(key)) records.set(key, { method, params, ...answer });
  };
  return { records, rpc: async (method, params = []) => {
    try {
      const result = await rpc(method, params);
      keep(method, params, { result });
      return result;
    } catch (err) {
      // A revert is an answer about the chain. A timeout or rate limit is not, so it is never stored.
      if (isExecutionFailure(err)) keep(method, params, { error: { message: err.message, code: err.code, data: err.data } });
      throw err;
    }
  } };
}

/** Answer only from records. A missing entry is an error, never a live read. */
export function replayer(records) {
  return async (method, params = []) => {
    const hit = records.get(keyOf(method, params));
    if (!hit) throw new Error('Not in the replay cache: ' + keyOf(method, params).slice(0, 200));
    if (hit.error) throw Object.assign(new Error(hit.error.message), { code: hit.error.code, data: hit.error.data });
    return structuredClone(hit.result);
  };
}

/** One JSON record per line, sorted so that a new recording gives a readable diff. */
export const serialize = records => [...records.keys()].sort().map(k => JSON.stringify(records.get(k)) + '\n').join('');

export function parse(text) {
  const records = new Map();
  text.split('\n').forEach((line, i) => {
    if (!line) return;
    let record = null;
    try { record = JSON.parse(line); } catch { /* reported below */ }
    const valid = typeof record?.method === 'string' && Array.isArray(record.params) &&
      (Object.hasOwn(record, 'result') !== (typeof record.error?.message === 'string'));
    if (!valid) throw new Error('Invalid replay cache record at line ' + (i + 1));
    const key = keyOf(record.method, record.params);
    if (records.has(key)) throw new Error('Duplicate replay cache record at line ' + (i + 1));
    records.set(key, record);
  });
  return records;
}
