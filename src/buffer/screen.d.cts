export const screenTool: {
  name: 'capture_vm_screen'
  description: string
  inputSchema: { type: 'object'; properties: {}; additionalProperties: false }
}
export const maxScreenUrl: number
export function parseScreen(url: unknown): { data: string; mimeType: 'image/png' | 'image/jpeg' }
