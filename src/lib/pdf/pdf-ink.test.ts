import { describe, expect, it } from "vitest"
import {
  inkStorageChanges,
  inkStrokeHit,
  inkStrokesFromAnnotations,
  type InkStroke,
} from "./pdf-ink"

describe("pdf-ink", () => {
  const fileStrokes = inkStrokesFromAnnotations([
    {
      annotationType: 15,
      id: "7R",
      inkLists: [
        [0, 0, 10, 0],
        [0, 20, 10, 20],
      ],
      color: [255, 0, 0],
      opacity: 1,
      borderStyle: { width: 2 },
      popupRef: null,
    },
    // pdf.js 自由高亮的轮廓不当笔迹
    { annotationType: 15, id: "8R", it: "InkHighlight", inkLists: [[1, 1]] },
    { annotationType: 9, id: "9R" },
  ])

  it("reads file ink as one stroke per InkList", () => {
    expect(fileStrokes).toHaveLength(2)
    expect(fileStrokes[0]).toMatchObject({
      tool: "pen",
      color: "#ff0000",
      width: 2,
      points: [0, 0, 0.5, 10, 0, 0.5],
      annotationId: "7R",
    })
  })

  it("hits strokes within radius of a segment", () => {
    expect(inkStrokeHit(fileStrokes[0], 5, 1.5, 1)).toBe(true)
    expect(inkStrokeHit(fileStrokes[0], 5, 5, 1)).toBe(false)
  })

  it("leaves untouched file ink alone and only writes new strokes", () => {
    const added: InkStroke = {
      tool: "highlighter",
      color: "#facc15",
      width: 10,
      points: [1, 2, 0.5, 3, 4, 0.5],
    }
    const changes = inkStorageChanges(
      new Map([[0, fileStrokes]]),
      new Map([[0, [...fileStrokes, added]]])
    )
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      annotationType: 15,
      pageIndex: 0,
      color: [250, 204, 21],
      opacity: 0.35,
      thickness: 10,
      rect: [-19, -18, 23, 24],
      paths: { points: [[1, 2, 3, 4]] },
    })
  })

  it("erasing one InkList deletes the annotation and rewrites the rest", () => {
    const changes = inkStorageChanges(
      new Map([[0, fileStrokes]]),
      new Map([[0, [fileStrokes[1]]]])
    )
    expect(changes).toEqual([
      { id: "7R", deleted: true, pageIndex: 0, popupRef: "" },
      expect.objectContaining({
        paths: expect.objectContaining({ points: [[0, 20, 10, 20]] }),
      }),
    ])
  })
})
