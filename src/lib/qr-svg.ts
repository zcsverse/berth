/**
 * 本地零依赖 QR Code 生成器（ISO/IEC 18004，Byte 模式，ECC-L，Version 1–10，最高支持 271 字节）。
 * 专用于本地离线渲染一次性配对链接二维码，不发起任何外部网络请求。
 */

// [总数据字节数, 每块纠错字节数, 块1数量, 块1数据字节, 块2数量, 块2数据字节]
const VERSION_L_PARAMS: readonly [
  number,
  number,
  number,
  number,
  number,
  number,
][] = [
  [0, 0, 0, 0, 0, 0], // placeholder v0
  [19, 7, 1, 19, 0, 0], // v1 (21x21)
  [34, 10, 1, 34, 0, 0], // v2 (25x25)
  [55, 15, 1, 55, 0, 0], // v3 (29x29)
  [80, 20, 1, 80, 0, 0], // v4 (33x33)
  [108, 26, 1, 108, 0, 0], // v5 (37x37)
  [136, 18, 2, 68, 0, 0], // v6 (41x41)
  [156, 20, 2, 78, 0, 0], // v7 (45x45)
  [194, 24, 2, 97, 0, 0], // v8 (49x49)
  [232, 30, 2, 116, 0, 0], // v9 (53x53)
  [274, 18, 2, 68, 2, 69], // v10 (57x57)
]

const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]

// Version 7..10 18-bit version info
const VERSION_INFO: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
}

// GF(256) 乘法（本原多项式 x^8 + x^4 + x^3 + x^2 + 1 = 0x11d）
function gfMul(a: number, b: number): number {
  let res = 0
  let x = a
  let y = b
  for (let i = 0; i < 8; i += 1) {
    if (y & 1) res ^= x
    const hi = x & 0x80
    x = (x << 1) & 0xff
    if (hi) x ^= 0x1d
    y >>= 1
  }
  return res
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  let root = 1
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
    root = gfMul(root, 2)
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen)
  const rem = new Uint8Array(ecLen)
  for (const byte of data) {
    const factor = byte ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecLen - 1] = 0
    for (let i = 0; i < ecLen; i += 1) {
      rem[i] ^= gfMul(gen[i + 1], factor)
    }
  }
  return rem
}

function formatBitsL(mask: number): number {
  // ECC Level L = 01
  const data = (0b01 << 3) | (mask & 7)
  let rem = data
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >> 9) * 0x537)
  }
  return ((data << 10) | rem) ^ 0x5412
}

/** 将 UTF-8 字符串编码为 QR 矩阵（`true` 为深色模块），超出 Version 10 容量返回 `null`。 */
export function encodeQrMatrix(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text)
  let version = 0
  for (let v = 1; v <= 10; v += 1) {
    const [totalData] = VERSION_L_PARAMS[v]
    const countBits = v <= 9 ? 8 : 16
    const maxBytes = Math.floor((totalData * 8 - 4 - countBits) / 8)
    if (bytes.length <= maxBytes) {
      version = v
      break
    }
  }
  if (version === 0) return null

  const [totalData, ecLen, g1Count, g1Len, g2Count, g2Len] =
    VERSION_L_PARAMS[version]
  const countBits = version <= 9 ? 8 : 16

  // 1. 构造位流（Byte 模式 0100 + 长度 + 数据 + 终止符 + 填充字节）
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1)
    }
  }
  pushBits(0b0100, 4)
  pushBits(bytes.length, countBits)
  for (const b of bytes) pushBits(b, 8)
  const capBits = totalData * 8
  pushBits(0, Math.min(4, capBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  let padToggle = 0
  while (bits.length < capBits) {
    pushBits(padToggle === 0 ? 0xec : 0x11, 8)
    padToggle ^= 1
  }

  const dataBytes = new Uint8Array(totalData)
  for (let i = 0; i < totalData; i += 1) {
    let b = 0
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i * 8 + j]
    dataBytes[i] = b
  }

  // 2. 分块并生成 Reed-Solomon 纠错码，再按列交织
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let cursor = 0
  for (let i = 0; i < g1Count; i += 1) {
    const block = dataBytes.slice(cursor, cursor + g1Len)
    cursor += g1Len
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, ecLen))
  }
  for (let i = 0; i < g2Count; i += 1) {
    const block = dataBytes.slice(cursor, cursor + g2Len)
    cursor += g2Len
    dataBlocks.push(block)
    ecBlocks.push(rsRemainder(block, ecLen))
  }

  const codewords: number[] = []
  const maxDataLen = Math.max(g1Len, g2Len)
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) codewords.push(block[i])
    }
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const block of ecBlocks) codewords.push(block[i])
  }

  // 3. 放置功能图形
  const size = version * 4 + 17
  const matrix: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false)
  )
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false)
  )

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    matrix[r][c] = dark
    isFunction[r][c] = true
  }

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr
        const c = left + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const border = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFunc(r, c, inOuter && (border || center))
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version]
  for (const r of centers) {
    for (const c of centers) {
      if (isFunction[r][c]) continue
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc))
          setFunc(r + dr, c + dc, dist !== 1)
        }
      }
    }
  }

  // Format info reserve + dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false)
      setFunc(i, 8, false)
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    setFunc(8, i, false)
    setFunc(i, 8, false)
  }
  setFunc(size - 8, 8, true)

  // Version info (v >= 7)
  if (version >= 7) {
    const bits18 = VERSION_INFO[version]
    for (let i = 0; i < 18; i += 1) {
      const bit = ((bits18 >>> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunc(a, b, bit)
      setFunc(b, a, bit)
    }
  }

  // 4. 按蛇形填充数据位 + 固定掩码 0 ((r + c) % 2 === 0)
  const mask = 0
  let bitIdx = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((size - 1 - right) >> 1) % 2 === 0
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx
        if (isFunction[r][c]) continue
        let dark = false
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1
          bitIdx += 1
        }
        if ((r + c) % 2 === 0) dark = !dark
        matrix[r][c] = dark
      }
    }
  }

  // 5. 写入格式信息（ECC-L + mask 0）
  const fmt = formatBitsL(mask)
  for (let i = 0; i <= 5; i += 1) setFunc(8, i, ((fmt >>> i) & 1) === 1)
  setFunc(8, 7, ((fmt >>> 6) & 1) === 1)
  setFunc(8, 8, ((fmt >>> 7) & 1) === 1)
  setFunc(7, 8, ((fmt >>> 8) & 1) === 1)
  for (let i = 9; i < 15; i += 1) setFunc(14 - i, 8, ((fmt >>> i) & 1) === 1)
  for (let i = 0; i < 8; i += 1)
    setFunc(size - 1 - i, 8, ((fmt >>> i) & 1) === 1)
  for (let i = 8; i < 15; i += 1)
    setFunc(8, size - 15 + i, ((fmt >>> i) & 1) === 1)

  return matrix
}

/** 将 QR 矩阵转为单个 SVG `<path d="...">` 字符串与 viewBox 尺寸（含 2 格静区）。 */
export function encodeQrSvgPath(
  text: string,
  quietZone = 2
): { viewBox: number; path: string } | null {
  const matrix = encodeQrMatrix(text)
  if (!matrix) return null
  const n = matrix.length
  const parts: string[] = []
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (matrix[r][c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`)
      }
    }
  }
  return { viewBox: n + quietZone * 2, path: parts.join("") }
}
