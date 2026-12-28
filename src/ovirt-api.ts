export type OvirtProfile = {
  id: string
  name: string
  address: string
  username: string
  saved: boolean
  fingerprint?: string
  autoConnect: string[]
}
export type OvirtDraft = {
  id?: string
  name: string
  address: string
  username: string
  password?: string
  remember: boolean
}
export type OvirtVm = { id: string; name: string; status: string }
export type CertificatePrompt = {
  id: string
  address: string
  issuer: string
  expires: number
  fingerprint: string
  previous?: string
}
export type OvirtRequest =
  | { type: 'state' | 'cancel' }
  | { type: 'accept'; id: string }
  | { type: 'save'; draft: OvirtDraft }
  | { type: 'list'; id: string; refresh?: boolean }
  | { type: 'remove'; id: string }
  | { type: 'auto'; id: string; vmId: string; enabled: boolean }
  | { type: 'connect'; id: string; vmId: string }

export type OvirtState = {
  profiles: OvirtProfile[]
  signedIn: string[]
  id?: string
  machines?: OvirtVm[]
  certificate?: CertificatePrompt
  error?: string
}
