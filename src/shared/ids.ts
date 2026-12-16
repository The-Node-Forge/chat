const TIME_WIDTH = 9;
const SEQ_WIDTH = 4;
const SEQ_LIMIT = 36 ** SEQ_WIDTH;

const pad = (n: number, width: number) => n.toString(36).padStart(width, '0');

// ids sort lexicographically in creation order, even within one ms or with a skewed clock
export function createIdGenerator(now: () => number = Date.now): () => string {
  let lastTime = 0;
  let seq = -1;
  return () => {
    const t = now();
    if (t > lastTime) {
      lastTime = t;
      seq = 0;
    } else {
      seq += 1;
      if (seq >= SEQ_LIMIT) {
        lastTime += 1;
        seq = 0;
      }
    }
    return pad(lastTime, TIME_WIDTH) + pad(seq, SEQ_WIDTH);
  };
}
