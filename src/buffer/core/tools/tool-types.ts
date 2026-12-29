// The same property definitions drive MCP discovery and validation before
// signing a request. Arguments are still untrusted at the tool boundary.
export type ToolArgs = Record<string, unknown>
export type StringRule = {
  type: 'string'
  minLength?: number
  maxLength?: number
  enum?: string[]
  pattern?: string
  description?: string
}
export type IntegerRule = {
  type: 'integer'
  minimum: number
  maximum: number
  description?: string
}
export type ObjectRule = {
  type: 'object'
  properties: Record<string, Rule>
  required: string[]
  additionalProperties: false
}
export type Rule =
  | StringRule
  | IntegerRule
  | ObjectRule
  | { type: 'boolean'; default?: boolean; description?: string }
  | { type: 'array'; items: Rule; minItems?: number; maxItems?: number; uniqueItems?: boolean }

export type ToolSpec<T = Rule> = [
  name: string,
  description: string,
  properties: Record<string, T>,
  required?: string[],
  write?: boolean,
]

export const validInteger = (value: unknown, rule: IntegerRule) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= rule.minimum && value <= rule.maximum

export const isRecord = (value: unknown): value is ToolArgs =>
  !!value && Object.getPrototypeOf(value) === Object.prototype
