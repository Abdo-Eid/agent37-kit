import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';

export const id = 'ab12cd34ef';
export const control = 'https://api.agent37.com/v1/instances';
export const exec = `https://sandbox.agent37.app/v1/instances/${id}/exec`;
export const output = { exit_code: 0, stdout: '', stderr: '', truncated: false };

/**
 * Answer each `https.request` with the next reply: a body (200), a
 * `[status, body]` pair, or an Error for a dropped connection. Returns the
 * recorded requests. Every reply must be used.
 */
export function mock(t, ...replies) {
  const calls = [];
  t.mock.method(https, 'request', (url, options, respond) => {
    const req = new EventEmitter();
    req.end = data => {
      calls.push({ url, ...options, body: data && JSON.parse(data) });
      const next = replies.shift();
      assert.ok(next, 'unexpected HTTP request');
      if (next instanceof Error) return req.emit('error', next);
      const [status, body] = Array.isArray(next) ? next : [200, next];
      const res = Readable.from([typeof body === 'string' ? body : JSON.stringify(body)]);
      res.statusCode = status;
      respond(res);
    };
    return req;
  });
  t.after(() => assert.equal(replies.length, 0, 'unused HTTP replies'));
  return calls;
}
