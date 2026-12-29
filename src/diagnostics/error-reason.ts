const structured = /\{|\[(?=\s*(?:["[{0-9-]|true\b|false\b|null\b))/
const newline = /[\r\n\u2028\u2029]/
const unavailable = 'Сервер вернул ошибку без подробностей.'

// Codex can include a JSON response between an HTTP status and a request URL.
// Extract the reason before truncation or redaction can break the JSON. Never
// fall back to the raw body, which can include a copy of the user's input.
export function errorReason(value: string): string {
  const start = value.search(structured)
  if (start < 0) return value
  // JSON on a later line can be part of a command's output or a file excerpt.
  const prefix = value.slice(0, start).trimStart()
  if (newline.test(prefix)) return prefix.split(newline, 1)[0]
  if (value[start] !== '{' || value.length > 64 * 1024) return unavailable
  try {
    const body = JSON.parse(value.slice(start, value.lastIndexOf('}') + 1))
    const reason = body.error?.message ?? body.message
    if (typeof reason === 'string' && reason.trim() && !structured.test(reason))
      return reason.trim().split(newline, 1)[0]
  } catch {
    // Missing or truncated response.
  }
  return unavailable
}
