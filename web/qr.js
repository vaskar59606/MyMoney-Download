/* Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1-20)
 * Direct JS port of MyMoney's QrMatrixEncoder.kt — works 100% offline with zero CDNs. */
(function (global) {
  const ECC_CW = [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28];
  const NUM_BLK = [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8];
  const ECC_FMT_L = 1;

  function rawDataModules(ver) {
    let r = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
      const n = Math.floor(ver / 7) + 2;
      r -= (25 * n - 10) * n - 55;
      if (ver >= 7) r -= 36;
    }
    return r;
  }

  function dataCodewords(ver) {
    return Math.floor(rawDataModules(ver) / 8) - ECC_CW[ver] * NUM_BLK[ver];
  }

  function alignPositions(ver) {
    if (ver === 1) return [];
    const n = Math.floor(ver / 7) + 2;
    const step = ver === 32 ? 26 : Math.floor((ver * 4 + n * 2 + 1) / (n * 2 - 2)) * 2;
    const res = new Array(n);
    res[0] = 6;
    let pos = ver * 4 + 10;
    for (let i = n - 1; i >= 1; i--) {
      res[i] = pos;
      pos -= step;
    }
    return res;
  }

  function rsMul(x, y) {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
      z = ((z << 1) ^ ((z >>> 7) * 0x11d)) & 0xff;
      z ^= (((y >>> i) & 1) * x) & 0xff;
    }
    return z & 0xff;
  }

  function rsDivisor(deg) {
    const res = new Uint8Array(deg);
    res[deg - 1] = 1;
    let root = 1;
    for (let i = 0; i < deg; i++) {
      for (let j = 0; j < deg; j++) {
        res[j] = rsMul(res[j], root);
        if (j + 1 < deg) res[j] ^= res[j + 1];
      }
      root = rsMul(root, 0x02);
    }
    return res;
  }

  function rsRemainder(data, div) {
    const res = new Uint8Array(div.length);
    for (let b = 0; b < data.length; b++) {
      const f = data[b] ^ res[0];
      res.copyWithin(0, 1);
      res[res.length - 1] = 0;
      for (let i = 0; i < div.length; i++) {
        res[i] ^= rsMul(div[i], f);
      }
    }
    return res;
  }

  function addEccAndInterleave(data, ver) {
    const numBlk = NUM_BLK[ver];
    const blkEcc = ECC_CW[ver];
    const rawCw = Math.floor(rawDataModules(ver) / 8);
    const numShort = numBlk - (rawCw % numBlk);
    const shortLen = Math.floor(rawCw / numBlk);
    const div = rsDivisor(blkEcc);
    const blocks = [];
    let k = 0;
    for (let i = 0; i < numBlk; i++) {
      const datLen = shortLen - blkEcc + (i < numShort ? 0 : 1);
      const dat = data.slice(k, k + datLen);
      k += datLen;
      const ecc = rsRemainder(dat, div);
      const blk = new Uint8Array(shortLen + 1);
      blk.set(dat, 0);
      blk.set(ecc, i < numShort ? shortLen - blkEcc : dat.length);
      blocks.push(blk);
    }
    const out = new Uint8Array(rawCw);
    let idx = 0;
    const maxData = shortLen - blkEcc + 1;
    for (let i = 0; i < maxData; i++) {
      for (let j = 0; j < numBlk; j++) {
        if (i !== shortLen - blkEcc || j >= numShort) out[idx++] = blocks[j][i];
      }
    }
    for (let i = 0; i < blkEcc; i++) {
      for (let j = 0; j < numBlk; j++) {
        const eccPos = (j < numShort ? shortLen - blkEcc : shortLen - blkEcc + 1) + i;
        out[idx++] = blocks[j][eccPos];
      }
    }
    return out;
  }

  function encodeQr(text) {
    const bytes = new TextEncoder().encode(text);
    let ver = -1;
    for (let v = 1; v <= 20; v++) {
      const cap = dataCodewords(v) * 8;
      const cntBits = v <= 9 ? 8 : 16;
      if (4 + cntBits + bytes.length * 8 <= cap) {
        ver = v;
        break;
      }
    }
    if (ver < 1) throw new Error("QR payload too long");

    const bits = [];
    const push = (val, cnt) => {
      for (let i = cnt - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    push(0b0100, 4);
    push(bytes.length, ver <= 9 ? 8 : 16);
    for (const b of bytes) push(b, 8);
    const capBits = dataCodewords(ver) * 8;
    push(0, Math.min(4, capBits - bits.length));
    push(0, (8 - (bits.length % 8)) % 8);
    let pad = 0xec;
    while (bits.length < capBits) {
      push(pad, 8);
      pad = pad === 0xec ? 0x11 : 0xec;
    }
    const raw = new Uint8Array(Math.ceil(bits.length / 8));
    for (let i = 0; i < bits.length; i++) {
      if (bits[i]) raw[i >>> 3] |= 1 << (7 - (i & 7));
    }

    const codewords = addEccAndInterleave(raw, ver);
    const size = ver * 4 + 17;
    const mod = Array.from({ length: size }, () => new Uint8Array(size));
    const func = Array.from({ length: size }, () => new Uint8Array(size));
    const setF = (x, y, d) => { mod[y][x] = d ? 1 : 0; func[y][x] = 1; };

    for (let i = 0; i < size; i++) {
      setF(6, i, i % 2 === 0);
      setF(i, 6, i % 2 === 0);
    }
    const drawFinder = (cx, cy) => {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const x = cx + dx, y = cy + dy;
          if (x >= 0 && x < size && y >= 0 && y < size) {
            const dist = Math.max(Math.abs(dx), Math.abs(dy));
            setF(x, y, dist !== 2 && dist !== 4);
          }
        }
      }
    };
    drawFinder(3, 3);
    drawFinder(size - 4, 3);
    drawFinder(3, size - 4);

    const ap = alignPositions(ver);
    for (let i = 0; i < ap.length; i++) {
      for (let j = 0; j < ap.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            setF(ap[i] + dx, ap[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
          }
        }
      }
    }

    const drawFmt = (mask) => {
      const data = (ECC_FMT_L << 3) | mask;
      let rem = data;
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      const b = ((data << 10) | rem) ^ 0x5412;
      for (let i = 0; i <= 5; i++) setF(8, i, (b >>> i) & 1);
      setF(8, 7, (b >>> 6) & 1);
      setF(8, 8, (b >>> 7) & 1);
      setF(7, 8, (b >>> 8) & 1);
      for (let i = 9; i < 15; i++) setF(14 - i, 8, (b >>> i) & 1);
      for (let i = 0; i < 8; i++) setF(size - 1 - i, 8, (b >>> i) & 1);
      for (let i = 8; i < 15; i++) setF(8, size - 15 + i, (b >>> i) & 1);
      setF(8, size - 8, 1);
    };
    drawFmt(0);

    if (ver >= 7) {
      let rem = ver;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      const vb = (ver << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const dark = (vb >>> i) & 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setF(a, b, dark);
        setF(b, a, dark);
      }
    }

    let bitIdx = 0;
    let right = size - 1;
    while (right >= 1) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (!func[y][x] && bitIdx < codewords.length * 8) {
            mod[y][x] = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1);
            bitIdx++;
          }
        }
      }
      right -= 2;
    }

    const applyMask = (mask) => {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (func[y][x]) continue;
          let inv = false;
          switch (mask) {
            case 0: inv = (x + y) % 2 === 0; break;
            case 1: inv = y % 2 === 0; break;
            case 2: inv = x % 3 === 0; break;
            case 3: inv = (x + y) % 3 === 0; break;
            case 4: inv = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
            case 5: inv = ((x * y) % 2) + ((x * y) % 3) === 0; break;
            case 6: inv = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
            case 7: inv = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          }
          if (inv) mod[y][x] ^= 1;
        }
      }
    };

    const penalty = () => {
      let p = 0;
      for (let y = 0; y < size; y++) {
        let rc = mod[y][0], rl = 1;
        for (let x = 1; x < size; x++) {
          if (mod[y][x] === rc) rl++;
          else { if (rl >= 5) p += 3 + (rl - 5); rc = mod[y][x]; rl = 1; }
        }
        if (rl >= 5) p += 3 + (rl - 5);
      }
      for (let x = 0; x < size; x++) {
        let rc = mod[0][x], rl = 1;
        for (let y = 1; y < size; y++) {
          if (mod[y][x] === rc) rl++;
          else { if (rl >= 5) p += 3 + (rl - 5); rc = mod[y][x]; rl = 1; }
        }
        if (rl >= 5) p += 3 + (rl - 5);
      }
      for (let y = 0; y < size - 1; y++) {
        for (let x = 0; x < size - 1; x++) {
          const c = mod[y][x];
          if (c === mod[y][x + 1] && c === mod[y + 1][x] && c === mod[y + 1][x + 1]) p += 3;
        }
      }
      let dark = 0;
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) dark += mod[y][x];
      const total = size * size;
      p += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
      return p;
    };

    let bestMask = 0, bestPen = Infinity;
    for (let m = 0; m < 8; m++) {
      applyMask(m);
      drawFmt(m);
      const pen = penalty();
      if (pen < bestPen) { bestPen = pen; bestMask = m; }
      applyMask(m);
    }
    applyMask(bestMask);
    drawFmt(bestMask);

    return { size, version: ver, modules: mod };
  }

  function renderQrSvg(text, opts) {
    const o = opts || {};
    const margin = o.margin != null ? o.margin : 3;
    const fg = o.fg || "#1E2414";
    const bg = o.bg || "#FFFFFF";
    const qr = encodeQr(text);
    const total = qr.size + margin * 2;
    let d = "";
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (qr.modules[y][x]) d += `M${x + margin},${y + margin}h1v1h-1z`;
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="RupeeQuill Web QR Code"><rect width="${total}" height="${total}" fill="${bg}"/><path d="${d}" fill="${fg}"/></svg>`;
  }

  global.MyMoneyQR = { encode: encodeQr, renderSvg: renderQrSvg };
})(typeof window !== "undefined" ? window : globalThis);
