import { describe, expect, it } from "vitest"
import {
  MAX_SAVED_VIEWPORTS,
  applySavedViewport,
  normalizeViewport,
  sameViewport,
  updateViewportMap,
} from "../viewport.js"

describe("excalidraw viewport persistence", () => {
  it("normalizes appState zoom object and plain numeric zoom", () => {
    expect(
      normalizeViewport({ zoom: { value: 0.75 }, scrollX: -120, scrollY: 48 })
    ).toEqual({ zoom: 0.75, scrollX: -120, scrollY: 48 })
    expect(normalizeViewport({ zoom: 1.5, scrollX: 10, scrollY: 20 })).toEqual({
      zoom: 1.5,
      scrollX: 10,
      scrollY: 20,
    })
    expect(
      normalizeViewport({ zoom: { value: 0 }, scrollX: 0, scrollY: 0 })
    ).toBeNull()
    expect(
      normalizeViewport({ zoom: { value: 1 }, scrollX: Number.NaN, scrollY: 0 })
    ).toBeNull()
    expect(normalizeViewport(null)).toBeNull()
  })

  it("compares viewports within floating tolerance", () => {
    const a = { zoom: 0.85, scrollX: 100, scrollY: -50 }
    expect(
      sameViewport(a, { zoom: 0.85005, scrollX: 100.2, scrollY: -49.8 })
    ).toBe(true)
    expect(sameViewport(a, { zoom: 0.9, scrollX: 100, scrollY: -50 })).toBe(
      false
    )
    expect(sameViewport(a, { zoom: 0.85, scrollX: 105, scrollY: -50 })).toBe(
      false
    )
  })

  it("merges saved viewport into initial scene without mutating input", () => {
    const scene = {
      type: "excalidraw",
      elements: [{ id: "1" }],
      appState: { viewBackgroundColor: "#ffffff" },
    }
    const merged = applySavedViewport(scene, {
      zoom: 0.65,
      scrollX: -40,
      scrollY: 120,
    })
    expect(merged).toEqual({
      type: "excalidraw",
      elements: [{ id: "1" }],
      appState: {
        viewBackgroundColor: "#ffffff",
        zoom: { value: 0.65 },
        scrollX: -40,
        scrollY: 120,
      },
    })
    expect(scene.appState).toEqual({ viewBackgroundColor: "#ffffff" })
    expect(
      applySavedViewport(null, { zoom: 1.2, scrollX: 5, scrollY: 6 })
    ).toEqual({
      appState: { zoom: { value: 1.2 }, scrollX: 5, scrollY: 6 },
    })
  })

  it("evicts oldest viewport entries beyond LRU cap", () => {
    let map = {}
    for (let i = 0; i < MAX_SAVED_VIEWPORTS + 5; i += 1) {
      map = updateViewportMap(map, `/proj/fig-${i}.excalidraw`, {
        zoom: 1,
        scrollX: i,
        scrollY: i,
      })
    }
    const keys = Object.keys(map)
    expect(keys).toHaveLength(MAX_SAVED_VIEWPORTS)
    expect(keys[0]).toBe("/proj/fig-5.excalidraw")
    expect(keys[keys.length - 1]).toBe(
      `/proj/fig-${MAX_SAVED_VIEWPORTS + 4}.excalidraw`
    )
  })
})
