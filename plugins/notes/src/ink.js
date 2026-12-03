// @ts-check
// 套索的几何：圈选、平移、包围框。笔迹轮廓与橡皮命中复用 PDF 手写的实现（src/lib/pdf/pdf-ink.ts）。

/** @typedef {import("./format.js").Stroke} Stroke */

/**
 * 射线法：点是否在多边形内。
 * @param {number} x
 * @param {number} y
 * @param {number[]} poly `[x, y, x, y, …]`
 */
export function pointInPolygon(x, y, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const [xi, yi, xj, yj] = [poly[i], poly[i + 1], poly[j], poly[j + 1]]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside
    }
  }
  return inside
}

/**
 * 圈到的笔迹：一半以上的点在套索里。
 * @param {Stroke[]} strokes
 * @param {number[]} poly
 */
export function lassoSelect(strokes, poly) {
  if (poly.length < 6) return []
  return strokes.filter((s) => {
    let hit = 0
    for (let i = 0; i < s.points.length; i += 3) {
      if (pointInPolygon(s.points[i], s.points[i + 1], poly)) hit++
    }
    return hit * 2 >= s.points.length / 3
  })
}

/**
 * 平移后的新笔迹（不改原对象：撤销快照还引用着它）。
 * @param {Stroke} s
 * @param {number} dx
 * @param {number} dy
 * @returns {Stroke}
 */
export function moveStroke(s, dx, dy) {
  return {
    ...s,
    points: s.points.map((v, i) =>
      i % 3 === 0 ? v + dx : i % 3 === 1 ? v + dy : v
    ),
  }
}

/** @param {Stroke[]} strokes */
export function bounds(strokes) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const s of strokes) {
    const pad = s.width / 2
    for (let i = 0; i < s.points.length; i += 3) {
      x0 = Math.min(x0, s.points[i] - pad)
      y0 = Math.min(y0, s.points[i + 1] - pad)
      x1 = Math.max(x1, s.points[i] + pad)
      y1 = Math.max(y1, s.points[i + 1] + pad)
    }
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}
