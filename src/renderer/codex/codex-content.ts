import { marked, type Token, type MarkedToken } from 'marked'
import { createElement, Check, Copy } from 'lucide'
import { bridge } from '../vm/viewer.ts'
import { hostName } from '../shell/platform.ts'

export function node<T extends keyof HTMLElementTagNameMap>(tag: T, className = '', text = '') {
  const n = document.createElement(tag)
  if (className) n.className = className
  if (text) n.textContent = text
  return n
}

export function copyButton(text: string, label: string) {
  const b = node('button', 'cx-copy')
  b.title = label
  b.setAttribute('aria-label', label)
  b.append(createElement(Copy))
  b.onclick = async () => {
    b.disabled = true
    try {
      const result = await bridge.buffer({ action: 'copy', text })
      if (result.error) throw Error()
      b.replaceChildren(createElement(Check))
      b.title = `Скопировано в буфер ${hostName}`
    } catch {
      b.textContent = 'Ошибка'
      b.title = `Не удалось скопировать в буфер ${hostName}`
    }
    setTimeout(() => {
      b.disabled = false
      b.replaceChildren(createElement(Copy))
      b.title = label
    }, 1700)
  }
  return b
}

// Replies and release notes are untrusted. Only construct these elements,
// never render supplied HTML, load external images, or follow links.
export function markdown(source: string, canCopy = true) {
  const fragment = document.createDocumentFragment()
  function append(parent: ParentNode, tokens: Token[]) {
    for (const token of tokens as MarkedToken[]) {
      switch (token.type) {
        case 'def':
        case 'space':
          break
        case 'br':
        case 'hr':
          parent.append(node(token.type))
          break
        case 'checkbox':
          parent.append(token.checked ? '☑ ' : '☐ ')
          break
        case 'codespan':
          parent.append(node('code', '', token.text))
          break
        case 'code': {
          const block = node('div', 'cx-snippet')
          const line = node('div', 'cx-language')
          line.append(node('span', '', token.lang?.split(/\s/)[0] || 'Код'))
          if (canCopy) line.append(copyButton(token.text, 'Копировать код'))
          const pre = node('pre')
          pre.append(node('code', '', token.text))
          block.append(line, pre)
          parent.append(block)
          break
        }
        case 'table': {
          const box = node('div', 'cx-table'),
            table = node('table')
          for (const row of [token.header, ...token.rows]) {
            const tr = node('tr')
            for (const cell of row) {
              const c = node(cell.header ? 'th' : 'td')
              append(c, cell.tokens)
              tr.append(c)
            }
            table.append(tr)
          }
          box.append(table)
          parent.append(box)
          break
        }
        case 'list': {
          const list = token.ordered ? node('ol') : node('ul')
          if (list instanceof HTMLOListElement && typeof token.start === 'number') list.start = token.start
          for (const item of token.items) {
            const li = node('li')
            append(li, item.tokens)
            list.append(li)
          }
          parent.append(list)
          break
        }
        case 'paragraph':
        case 'em':
        case 'del':
        case 'strong':
        case 'blockquote':
        case 'heading': {
          const section = node(
            token.type === 'paragraph' ? 'p' : token.type === 'heading' ? 'h3' : token.type,
          )
          append(section, token.tokens)
          parent.append(section)
          break
        }
        case 'link':
        case 'image': {
          const link = node('span', 'cx-link')
          append(link, token.tokens)
          if (token.text !== token.href) link.append(' (' + token.href + ')')
          parent.append(link)
          break
        }
        case 'text':
          if (token.tokens) append(parent, token.tokens)
          else parent.append(token.text)
          break
        case 'escape':
          parent.append(token.text)
          break
        default:
          parent.append(token.raw)
      }
    }
  }
  try {
    if (source.length > 131072) fragment.append(node('div', 'cx-raw', source))
    else append(fragment, marked.lexer(source))
  } catch {
    fragment.replaceChildren(node('div', 'cx-raw', source))
  }
  return fragment
}
