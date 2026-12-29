// One clock drives starts, sleeps and response dates; no network or real waiting.
export function upstreamFixture(script = []) {
  let clock = Date.now();
  let seed = 0x452;
  const starts = [],
    sleeps = [];
  const now = () => clock;
  const sleep = async (ms) => {
    sleeps.push(ms);
    clock += ms;
  };
  const fetch = async (url, options) => {
    starts.push({ url: String(url), at: clock, options });
    const item = script.shift();
    if (typeof item === 'function') return item(url, options);
    if (item instanceof Error) throw item;
    return item || new Response('ok');
  };
  return {
    now,
    sleep,
    fetch,
    random: () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    },
    starts,
    sleeps,
    advance: (ms) => (clock += ms),
  };
}
