// Module hooks for tests that check what the page loads and when. Each loaded file's URL is posted to the test, and a
// file named in `hold` waits to load until the test posts `{ release: name }`, as a slow network would delay it.
let port;
const waiting = new Map();

export function initialize(data) {
  port = data.port;
  for (const name of data.hold ?? []) {
    let release = () => {};
    waiting.set(name, { loaded: new Promise(resolve => (release = resolve)), release });
  }
  port.on('message', message => {
    const gate = waiting.get(message.release);
    if (gate) gate.release();
  });
}

export async function load(url, context, nextLoad) {
  if (url.startsWith('file:')) {
    port.postMessage(url);
    const gate = waiting.get(url.slice(url.lastIndexOf('/') + 1));
    if (gate) await gate.loaded;
  }
  return nextLoad(url, context);
}
