// Physical positions (set 1). The guest OS handles layout and modifier state.
export const scans: Record<string, number> = {
  Escape: 1,
  Backspace: 14,
  Tab: 15,
  Enter: 28,
  ControlLeft: 29,
  ShiftLeft: 42,
  Backslash: 43,
  ShiftRight: 54,
  NumpadMultiply: 55,
  AltLeft: 56,
  Space: 57,
  CapsLock: 58,
  NumLock: 69,
  ScrollLock: 70,
  IntlBackslash: 86,
  F11: 87,
  F12: 88,
  NumpadEnter: 0x11c,
  ControlRight: 0x11d,
  NumpadDivide: 0x135,
  AltRight: 0x138,
  PrintScreen: 0x137,
  Home: 0x147,
  ArrowUp: 0x148,
  PageUp: 0x149,
  ArrowLeft: 0x14b,
  ArrowRight: 0x14d,
  End: 0x14f,
  ArrowDown: 0x150,
  PageDown: 0x151,
  Insert: 0x152,
  Delete: 0x153,
  ContextMenu: 0x15d,
}
function row(first: number, codes: string) {
  codes.split(' ').forEach((key, i) => (scans[key.length === 1 ? 'Key' + key : key] = first + i))
}
row(2, 'Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal')
row(16, 'Q W E R T Y U I O P BracketLeft BracketRight')
row(30, 'A S D F G H J K L Semicolon Quote Backquote')
row(44, 'Z X C V B N M Comma Period Slash')
row(59, 'F1 F2 F3 F4 F5 F6 F7 F8 F9 F10')
row(
  71,
  'Numpad7 Numpad8 Numpad9 NumpadSubtract Numpad4 Numpad5 Numpad6 NumpadAdd Numpad1 Numpad2 Numpad3 Numpad0 NumpadDecimal',
)

export const shortcuts = {
  'ctrl-alt-del': [29, 56, 0x153],
  'ctrl-alt-backspace': [29, 56, 14],
  'alt-tab': [56, 15],
  super: [0x15b],
  'ctrl-c': [29, 46],
  'ctrl-v': [29, 47],
  'ctrl-shift-v': [29, 42, 47],
}
