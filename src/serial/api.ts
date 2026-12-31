export const maxSerialPorts = 12

// A macOS dial-in device and its callout peer share the same physical port.
export function serialDeviceKey(path: string) {
  return /^COM\d+$/i.test(path) ? path.toUpperCase() : path.replace(/^\/dev\/cu\./, '/dev/tty.')
}

export type SerialDevice = {
  path: string
  manufacturer?: string
  serialNumber?: string
  vendorId?: string
  productId?: string
}

// Device names can be reused by a different USB adapter between launches.
export function serialIdentity(device: SerialDevice) {
  return JSON.stringify([device.path, device.vendorId?.toLowerCase(), device.productId?.toLowerCase(), device.serialNumber])
}

export type SerialOptions = {
  path: string
  baudRate: number
  dataBits: 5 | 6 | 7 | 8
  stopBits: 1 | 2
  parity: 'none' | 'even' | 'odd'
  flow: 'none' | 'hardware' | 'software'
}

export type SerialCommand =
  | { type: 'list' }
  | { type: 'open'; options: SerialOptions; resume?: string }
  | { type: 'close'; id: number }
  | { type: 'write'; id: number; data: Uint8Array }
  | { type: 'break'; id: number }

export type SerialResult = { error?: string; ports?: SerialDevice[]; id?: number; identity?: string }
export type SerialEvent =
  | { type: 'data'; id: number; data: Uint8Array }
  | { type: 'closed'; id: number; error?: string }
