import { scans } from '../renderer/vm/keys.ts'

type Position = { x: number; y: number }
export type VmInput =
  | ({ action: 'move' } & Position)
  | ({ action: 'click' | 'double_click'; button?: 'left' | 'right' | 'middle' } & Position)
  | ({ action: 'drag'; toX: number; toY: number } & Position)
  | ({ action: 'scroll'; delta: number } & Position)
  | { action: 'key'; keys: string[] }
  | { action: 'type'; text: string }

// The desktop reserves Command for local shortcuts. VM Use sends Super directly to SPICE.
export const vmScans: Readonly<Record<string, number>> = { ...scans, MetaLeft: 0x15b, MetaRight: 0x15c }
export const vmKeyCodes = Object.keys(vmScans)
export const vmInputLimits = { coordinate: 65535, delta: 20, keys: 5, text: 256 }

const coordinate = (n: unknown) =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= vmInputLimits.coordinate

// Validate the whole command before emitting the first keystroke or mouse event.
// Enter and Tab are separate explicit key actions, never implicit in pasted text.
export function validInput(args: unknown): args is VmInput {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  const v = args as Record<string, unknown>
  const fields = Object.keys(v)
  const only = (...names: string[]) =>
    fields.length === names.length + 1 && fields.includes('action') && names.every((k) => fields.includes(k))

  if (v.action === 'type')
    return (
      only('text') &&
      typeof v.text === 'string' &&
      v.text.length > 0 &&
      v.text.length <= vmInputLimits.text &&
      !/[^\x20-\x7e]/.test(v.text)
    )
  if (v.action === 'key') {
    const keys = v.keys
    if (!only('keys') || !Array.isArray(keys) || !keys.length || keys.length > vmInputLimits.keys)
      return false
    for (const code of keys) if (typeof code !== 'string' || !Object.hasOwn(vmScans, code)) return false
    return new Set(keys).size === keys.length
  }
  if (!coordinate(v.x) || !coordinate(v.y)) return false
  switch (v.action) {
    case 'move':
      return only('x', 'y')
    case 'click':
    case 'double_click':
      return (
        only('x', 'y') ||
        (only('x', 'y', 'button') && (v.button === 'left' || v.button === 'middle' || v.button === 'right'))
      )
    case 'drag':
      return only('x', 'y', 'toX', 'toY') && coordinate(v.toX) && coordinate(v.toY)
    case 'scroll':
      return (
        only('x', 'y', 'delta') &&
        typeof v.delta === 'number' &&
        Number.isInteger(v.delta) &&
        v.delta !== 0 &&
        Math.abs(v.delta) <= vmInputLimits.delta
      )
    default:
      return false
  }
}
