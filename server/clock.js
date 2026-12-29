// Application and standalone entry points share the system clock implementation.
export const systemNow = () => Date.now();
export const monotonicNow = () => performance.now();
