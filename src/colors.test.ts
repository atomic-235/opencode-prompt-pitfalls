import { describe, expect, test } from "bun:test"

import { resolveColors } from "./colors"

describe("resolveColors", () => {
  test("reads the V2 token tree", () => {
    const theme = {
      text: {
        base: "#eeeeee",
        muted: "#888888",
        feedback: {
          success: { base: "#22c55e" },
          warning: { base: "#f59e0b" },
          error: { base: "#ef4444" },
        },
      },
    }
    expect(resolveColors(theme)).toEqual({
      text: "#eeeeee",
      muted: "#888888",
      success: "#22c55e",
      warning: "#f59e0b",
      error: "#ef4444",
    })
  })

  test("falls back to the flat legacy shape", () => {
    const theme = { text: "#ffffff", muted: "#777777", success: "#00ff00", warning: "#ffff00", error: "#ff0000" }
    expect(resolveColors(theme)).toEqual({
      text: "#ffffff",
      muted: "#777777",
      success: "#00ff00",
      warning: "#ffff00",
      error: "#ff0000",
    })
  })

  test("accepts RGBA-shaped values", () => {
    const colors = resolveColors({ text: { base: { r: 1, g: 2, b: 3, a: 1 } } })
    expect(colors.text).toEqual({ r: 1, g: 2, b: 3, a: 1 })
  })

  test("returns undefined for missing or unusable tokens without throwing", () => {
    expect(resolveColors(undefined)).toEqual({
      text: undefined,
      muted: undefined,
      success: undefined,
      warning: undefined,
      error: undefined,
    })
    expect(resolveColors({ text: { base: 42 } }).text).toBeUndefined()
    expect(resolveColors({ text: { feedback: { error: {} } } }).error).toBeUndefined()
  })
})
