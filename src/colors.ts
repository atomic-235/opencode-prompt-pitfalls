// Theme tokens differ across host versions, so every colour is resolved through
// a list of candidate paths and left undefined when nothing usable is found.
// `fg` is then omitted rather than guessed.

export type Color = string | { r: number } | undefined

export interface Colors {
  text: Color
  muted: Color
  success: Color
  warning: Color
  error: Color
}

const PATHS: Record<keyof Colors, string[][]> = {
  text: [["text", "base"], ["text"], ["current", "text"]],
  muted: [["text", "muted"], ["muted"], ["textMuted"], ["current", "muted"]],
  success: [["text", "feedback", "success", "base"], ["success"], ["current", "success"]],
  warning: [["text", "feedback", "warning", "base"], ["warning"], ["current", "warning"]],
  error: [["text", "feedback", "error", "base"], ["error"], ["current", "error"]],
}

function isColor(value: unknown): value is Color {
  if (typeof value === "string") return value.length > 0
  return typeof value === "object" && value !== null && typeof (value as { r?: unknown }).r === "number"
}

function pick(root: Record<string, unknown>, paths: string[][]): Color {
  for (const keys of paths) {
    let cursor: unknown = root
    for (const key of keys) {
      if (typeof cursor !== "object" || cursor === null) {
        cursor = undefined
        break
      }
      cursor = (cursor as Record<string, unknown>)[key]
    }
    if (isColor(cursor)) return cursor
  }
  return undefined
}

export function resolveColors(theme: unknown): Colors {
  const root = (theme && typeof theme === "object" ? theme : {}) as Record<string, unknown>
  return {
    text: pick(root, PATHS.text),
    muted: pick(root, PATHS.muted),
    success: pick(root, PATHS.success),
    warning: pick(root, PATHS.warning),
    error: pick(root, PATHS.error),
  }
}

/** Props for a `<text>`: no `fg` at all when the token could not be resolved. */
export function fg(color: Color): { fg?: string | { r: number } } {
  return color === undefined ? {} : { fg: color }
}
