// Fastest Top-10 Word Frequency Sprint in Node.
//
// Input is ASCII: lowercase words (a-z) separated by whitespace. We scan the
// raw bytes once. A word of up to 10 letters is packed exactly into a number
// in base 32 (digits 1..26, so different lengths never collide and the value
// stays below 2^50). Words of 11..16 letters pack their first 10 letters the
// same way plus the remaining letters in a second base-32 number. Those are
// counted in a custom open-addressing hash table over typed arrays, keyed by
// the exact packed value (never by a lossy hash alone). Words of 1..3 letters
// are counted in a direct-indexed array. Words longer than 16 letters are
// counted in a Map keyed by the word itself, so hash-colliding or very long
// words are always distinguished by their full text.
//
// Lexicographic order for packed words is also numeric: padding the packed
// digits on the right with zeros to 10 digits makes a shorter prefix word
// sort before its extensions, exactly as byte order requires. The same trick
// pads the extra digits of 11..16 letter words to 6 digits.
//
// Selection is two passes over the distinct words: first find the 10th
// highest count, then collect the words above it and the lexicographically
// smallest words tied at it.

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';

type Candidate = {
  count: number;
  key: number; // packed first <=10 letters (0 for long words)
  extra: number; // packed letters 11..16 (0 otherwise)
  lexKey: number; // key padded right to 10 base-32 digits
  extraPad: number; // extra padded right to 6 base-32 digits
  word: string | null; // set for >16 letter words; decoded lazily otherwise
};

const POW32 = [
  1, 32, 1024, 32768, 1048576, 33554432, 1073741824, 34359738368,
  1099511627776, 35184372088832, 1125899906842624,
];

function decodeWord(key: number, extra: number): string {
  const codes: number[] = [];
  const head: number[] = [];
  let k = key;
  while (k > 0) {
    head.push(96 + (k % 32));
    k = Math.floor(k / 32);
  }
  for (let i = head.length - 1; i >= 0; i--) codes.push(head[i]);
  if (extra > 0) {
    const tail: number[] = [];
    let e = extra;
    while (e > 0) {
      tail.push(96 + (e % 32));
      e = Math.floor(e / 32);
    }
    for (let i = tail.length - 1; i >= 0; i--) codes.push(tail[i]);
  }
  return String.fromCharCode(...codes);
}

// Negative when the described word sorts before candidate b (byte order).
function compareToCandidate(
  lexKey: number,
  extraPad: number,
  key: number,
  extra: number,
  word: string | null,
  b: Candidate,
): number {
  if (word !== null || b.word !== null) {
    const aw = word !== null ? word : decodeWord(key, extra);
    if (b.word === null) b.word = decodeWord(b.key, b.extra);
    return aw < b.word ? -1 : 1;
  }
  if (lexKey !== b.lexKey) return lexKey < b.lexKey ? -1 : 1;
  return extraPad < b.extraPad ? -1 : 1;
}

function main(): void {
  const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const names = readdirSync(inDir);
  let name = names[0];
  for (const n of names) {
    if (n.endsWith('.in')) {
      name = n;
      break;
    }
  }
  const id = name.endsWith('.in') ? name.slice(0, -3) : name;
  const buf = readFileSync(inDir + '/' + name);
  const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
  const n = u8.length;

  // Hash table for words of 4..16 letters (1..3 use the direct array).
  let cap = 1024;
  while (cap < 131072 && cap * 8 < n) cap <<= 1;
  let mask = cap - 1;
  let shift = 32 - Math.log2(cap);
  let growAt = (cap * 7) / 10;
  let keys = new Float64Array(cap);
  let extras = new Int32Array(cap);
  let counts = new Int32Array(cap);
  let slots = new Int32Array(growAt + 1);
  let distinct = 0;

  // Direct counts for 1..3 letter words: packed key < 32^3 = 32768.
  const dcounts = new Int32Array(32768);
  const dlist = new Int32Array(18278);
  let ddistinct = 0;

  // Words longer than 16 letters, keyed by their full text.
  const longMap = new Map<string, number>();
  let text: string | null = null;

  let i = 0;
  while (i < n) {
    while (i < n && u8[i] < 97) i++;
    if (i >= n) break;
    let key = 0;
    let len = 0;
    while (i < n) {
      const c = u8[i];
      if (c < 97) break;
      key = key * 32 + (c - 96);
      len++;
      i++;
    }
    if (len <= 3) {
      if (dcounts[key] === 0) dlist[ddistinct++] = key;
      dcounts[key]++;
    } else if (len <= 16) {
      let extra = 0;
      if (len > 10) {
        // key accumulated past 10 letters is not exact; repack from bytes.
        key = 0;
        const start = i - len;
        for (let j = start; j < start + 10; j++) key = key * 32 + (u8[j] - 96);
        for (let j = start + 10; j < i; j++) extra = extra * 32 + (u8[j] - 96);
      }
      let idx = Math.imul((key | 0) ^ extra, 2654435761) >>> shift;
      for (;;) {
        const k = keys[idx];
        if (k === key && extras[idx] === extra) {
          counts[idx]++;
          break;
        }
        if (k === 0) {
          if (distinct >= growAt) {
            // Grow and rehash, then probe again for this word.
            const oldKeys = keys;
            const oldExtras = extras;
            const oldCounts = counts;
            const oldSlots = slots;
            cap <<= 1;
            mask = cap - 1;
            shift -= 1;
            growAt = (cap * 7) / 10;
            keys = new Float64Array(cap);
            extras = new Int32Array(cap);
            counts = new Int32Array(cap);
            slots = new Int32Array(growAt + 1);
            for (let s = 0; s < distinct; s++) {
              const os = oldSlots[s];
              const ok = oldKeys[os];
              const oe = oldExtras[os];
              let ni = Math.imul((ok | 0) ^ oe, 2654435761) >>> shift;
              while (keys[ni] !== 0) ni = (ni + 1) & mask;
              keys[ni] = ok;
              extras[ni] = oe;
              counts[ni] = oldCounts[os];
              slots[s] = ni;
            }
            idx = Math.imul((key | 0) ^ extra, 2654435761) >>> shift;
            continue;
          }
          keys[idx] = key;
          extras[idx] = extra;
          counts[idx] = 1;
          slots[distinct++] = idx;
          break;
        }
        idx = (idx + 1) & mask;
      }
    } else {
      if (text === null) text = buf.toString('latin1');
      const w = text.slice(i - len, i);
      longMap.set(w, (longMap.get(w) | 0) + 1);
    }
  }

  const longWords = longMap.size > 0 ? Array.from(longMap.keys()) : [];
  const longCounts = longMap.size > 0 ? Array.from(longMap.values()) : [];
  const totalDistinct = ddistinct + distinct + longWords.length;

  // Pass 1: the 10th highest count (threshold), counts only.
  let threshold = -1;
  if (totalDistinct > 10) {
    const top: number[] = [];
    let minTop = Infinity;
    for (let j = 0; j < ddistinct; j++) {
      const c = dcounts[dlist[j]];
      if (top.length < 10) {
        top.push(c);
        if (c < minTop) minTop = c;
      } else if (c > minTop) {
        top[top.indexOf(minTop)] = c;
        minTop = top[0];
        for (let k = 1; k < 10; k++) if (top[k] < minTop) minTop = top[k];
      }
    }
    for (let j = 0; j < distinct; j++) {
      const c = counts[slots[j]];
      if (top.length < 10) {
        top.push(c);
        if (c < minTop) minTop = c;
      } else if (c > minTop) {
        top[top.indexOf(minTop)] = c;
        minTop = top[0];
        for (let k = 1; k < 10; k++) if (top[k] < minTop) minTop = top[k];
      }
    }
    for (let j = 0; j < longCounts.length; j++) {
      const c = longCounts[j];
      if (top.length < 10) {
        top.push(c);
        if (c < minTop) minTop = c;
      } else if (c > minTop) {
        top[top.indexOf(minTop)] = c;
        minTop = top[0];
        for (let k = 1; k < 10; k++) if (top[k] < minTop) minTop = top[k];
      }
    }
    threshold = minTop;
  }

  // Pass 2: words above the threshold, plus the lexicographically smallest
  // words tied at it (keep up to 10; the exact need is known afterwards).
  const winners: Candidate[] = [];
  const tied: Candidate[] = [];
  let worstTied = -1;
  const offerTied = (cand: Candidate): void => {
    if (tied.length < 10) {
      tied.push(cand);
      if (tied.length === 10) {
        worstTied = 0;
        for (let j = 1; j < 10; j++) {
          const t = tied[j];
          if (compareToCandidate(t.lexKey, t.extraPad, t.key, t.extra, t.word, tied[worstTied]) > 0) {
            worstTied = j;
          }
        }
      }
    } else if (
      compareToCandidate(cand.lexKey, cand.extraPad, cand.key, cand.extra, cand.word, tied[worstTied]) < 0
    ) {
      tied[worstTied] = cand;
      worstTied = 0;
      for (let j = 1; j < 10; j++) {
        const t = tied[j];
        if (compareToCandidate(t.lexKey, t.extraPad, t.key, t.extra, t.word, tied[worstTied]) > 0) {
          worstTied = j;
        }
      }
    }
  };

  const tiedQualifies = (
    lexKey: number,
    extraPad: number,
    key: number,
    extra: number,
    word: string | null,
  ): boolean =>
    tied.length < 10 ||
    compareToCandidate(lexKey, extraPad, key, extra, word, tied[worstTied]) < 0;

  for (let j = 0; j < ddistinct; j++) {
    const key = dlist[j];
    const c = dcounts[key];
    if (c < threshold) continue;
    const len = key < 32 ? 1 : key < 1024 ? 2 : 3;
    const lexKey = key * POW32[10 - len];
    if (c > threshold) {
      winners.push({ count: c, key, extra: 0, lexKey, extraPad: 0, word: null });
    } else if (tiedQualifies(lexKey, 0, key, 0, null)) {
      offerTied({ count: c, key, extra: 0, lexKey, extraPad: 0, word: null });
    }
  }
  for (let j = 0; j < distinct; j++) {
    const slot = slots[j];
    const c = counts[slot];
    if (c < threshold) continue;
    const key = keys[slot];
    const extra = extras[slot];
    let lexKey: number;
    let extraPad = 0;
    if (extra > 0) {
      lexKey = key;
      const elen =
        extra < 32 ? 1 : extra < 1024 ? 2 : extra < 32768 ? 3 : extra < 1048576 ? 4 : extra < 33554432 ? 5 : 6;
      extraPad = extra * POW32[6 - elen];
    } else {
      let len = 4;
      while (key >= POW32[len]) len++;
      lexKey = key * POW32[10 - len];
    }
    if (c > threshold) {
      winners.push({ count: c, key, extra, lexKey, extraPad, word: null });
    } else if (tiedQualifies(lexKey, extraPad, key, extra, null)) {
      offerTied({ count: c, key, extra, lexKey, extraPad, word: null });
    }
  }
  for (let j = 0; j < longWords.length; j++) {
    const c = longCounts[j];
    if (c < threshold) continue;
    const word = longWords[j];
    if (c > threshold) {
      winners.push({ count: c, key: 0, extra: 0, lexKey: 0, extraPad: 0, word });
    } else if (tiedQualifies(0, 0, 0, 0, word)) {
      offerTied({ count: c, key: 0, extra: 0, lexKey: 0, extraPad: 0, word });
    }
  }

  tied.sort((a, b) =>
    compareToCandidate(a.lexKey, a.extraPad, a.key, a.extra, a.word, b),
  );
  const need = Math.min(10 - winners.length, tied.length);
  const answer = winners.concat(tied.slice(0, need));
  answer.sort((a, b) => {
    if (a.count !== b.count) return b.count - a.count;
    return compareToCandidate(a.lexKey, a.extraPad, a.key, a.extra, a.word, b);
  });

  let out = '';
  for (const cand of answer) {
    const w = cand.word !== null ? cand.word : decodeWord(cand.key, cand.extra);
    out += w + ' ' + cand.count + '\n';
  }
  try {
    writeFileSync(outDir + '/' + id + '.out', out);
  } catch {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(outDir + '/' + id + '.out', out);
  }
}

main();
