export const screenTool: {
  name: 'capture_vm_screen'
  description: string
  inputSchema: { type: 'object'; properties: {}; additionalProperties: false }
}
export const vmSpeedTestTool: {
  name: 'vm_speed_test'
  description: string
  inputSchema: { type: 'object'; properties: {}; additionalProperties: false }
}
export const vmInputTool: {
  name: 'vm_input'
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required: ['action']
    additionalProperties: false
  }
}
export { validInput } from '../vm-input.ts'
export const attachmentTool: {
  name: 'read_chat_attachment'
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required: ['id', 'mode']
    additionalProperties: false
  }
}
export function validAttachmentArgs(args: unknown): args is {
  id: string
  mode: 'text' | 'search' | 'page' | 'hex'
  page?: number
  offset?: number
  query?: string
}
export const maxScreenUrl: number
export function parseScreen(url: unknown): { data: string; mimeType: 'image/png' | 'image/jpeg' }
