'use strict';
// A tiny push-to-async-iterator queue used to stream bytes from a node to an HTTP response.
class ChunkQueue {
  constructor() { this.items = []; this.waiters = []; this.done = false; this.error = null; }
  push(chunk) { if (this.done) return; const w = this.waiters.shift(); if (w) w.resolve({ value: chunk, done: false }); else this.items.push(chunk); }
  end() { this.done = true; for (const w of this.waiters.splice(0)) w.resolve({ value: undefined, done: true }); }
  fail(err) { this.error = err; this.done = true; for (const w of this.waiters.splice(0)) w.reject(err); }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.error) return Promise.reject(this.error);
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
      return: () => { this.end(); return Promise.resolve({ value: undefined, done: true }); },
    };
  }
}
module.exports = { ChunkQueue };
