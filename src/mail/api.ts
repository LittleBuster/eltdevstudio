export type MailAccount = {
  host: string
  port: number
  security: 'tls' | 'starttls'
  login: string
  from: string
  name: string
}

export type MailCertificate = {
  host: string
  port: number
  fingerprint: string
  issuer: string
  subject: string
  expires: string
  changed: boolean
}

export type MailAttachment = { id: string; name: string; size: number }
export type MailDraft = { to: string; cc: string; bcc: string; subject: string; text: string }
export type MailReceipt = { date: number; subject: string; accepted: string[]; rejected: string[] }

export type MailState = {
  account?: MailAccount
  saved: boolean
  fingerprint?: string
  certificate?: MailCertificate
  pendingSend?: boolean
  attachments: MailAttachment[]
  history: MailReceipt[]
  error?: string
  sent?: MailReceipt
}

type AccountCommand =
  | { action: 'state' | 'forget' | 'reject' }
  | { action: 'trust'; host: string; port: number; fingerprint: string }

export type MailCommand =
  | AccountCommand
  | { action: 'attach' | 'clear' | 'verify' }
  | { action: 'configure'; account: MailAccount; password: string; remember: boolean }
  | { action: 'remove'; id: string }
  | { action: 'send'; draft: MailDraft }

export type InboxAccount = Pick<MailAccount, 'host' | 'port' | 'login'>
export type InboxItem = {
  uid: number
  subject: string
  from: string
  address: string
  date: number
  unread: boolean
  size: number
}
export type InboxBatch = { items: InboxItem[]; validity: string; more: boolean }
export type InboxAttachment = MailAttachment & { canOpen: boolean }
export type InboxBody = { text: string; files: InboxAttachment[]; uid: number }
export type MailFolder = { id: string; name: string; contains: string; notify?: boolean }
export const fold = (text: string) => text.normalize('NFC').toLowerCase()
export type InboxState = {
  account?: InboxAccount
  saved: boolean
  fingerprint?: string
  certificate?: MailCertificate
  error?: string
  notice?: string
  folders: MailFolder[]
  items: InboxItem[]
  more: boolean
  body?: InboxBody
  updated?: number
}
export type InboxCommand =
  | AccountCommand
  | { action: 'configure'; account: InboxAccount; password: string; remember: boolean }
  | { action: 'refresh' | 'more' }
  | { action: 'read'; uid: number }
  | { action: 'openAttachment' | 'saveAttachment'; uid: number; id: string }
  | { action: 'folder'; id?: string; name: string; contains: string; notify?: boolean }
  | { action: 'deleteFolder'; id: string }
