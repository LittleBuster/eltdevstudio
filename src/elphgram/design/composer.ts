/**
 * @file composer.ts
 * @brief Добавляет переключатель форматирования к редактору Nova.
 */

/**
 * @brief Управляет редакторами в теневых деревьях чатов.
 * @param root Корень документа клиента.
 * @returns Функция включения или снятия улучшений в заданном дереве.
 */
export function createComposer(root: HTMLElement) {
  const observers = new WeakMap<ShadowRoot, MutationObserver>()
  const editor = 'el-chat-textarea'
  const buttonSelector = 'button.mac-format-toggle'

  /**
   * @brief Управляет видимостью панели через CSS без замены штатного поля ввода.
   * @returns Кнопка раскрытия форматирования.
   */
  function makeToggle() {
    const toggle = root.ownerDocument.createElement('button')
    toggle.type = 'button'
    toggle.className = 'mac-format-toggle'
    toggle.textContent = 'Aa'
    toggle.setAttribute('aria-label', 'Форматирование текста')
    function setExpanded(open: boolean) {
      toggle.setAttribute('aria-expanded', String(open))
      toggle.title = open ? 'Скрыть форматирование' : 'Показать форматирование'
    }
    setExpanded(false)
    toggle.addEventListener('mousedown', event => event.preventDefault())
    toggle.addEventListener('click', () => setExpanded(toggle.getAttribute('aria-expanded') !== 'true'))
    return toggle
  }

  /**
   * @brief Проверяет наличие редактора перед добавлением кнопки.
   * @param scope Теневое дерево модуля чатов.
   */
  function sync(scope: ShadowRoot) {
    for (const input of scope.querySelectorAll('el-chat-textarea .message-input')) {
      const icons = input.querySelector('.textarea-area .textarea-inside-icons')
      const current = input.querySelector(buttonSelector)
      if (
        !icons ||
        !input.querySelector(':scope > el-format-bar') ||
        !input.querySelector('textarea.chat-textarea')
      ) {
        current?.remove()
      } else if (current?.parentNode !== icons) {
        icons.prepend(current || makeToggle())
      }
    }
  }

  /**
   * @brief Отделяет смену редактора от перерисовки истории и списка чатов.
   * @param record Изменение дерева модуля чатов.
   * @returns true, если требуется повторная проверка редактора.
   */
  function touchesEditor(record: MutationRecord) {
    const { target, addedNodes } = record
    if (target instanceof Element) {
      if (target.closest(editor)) return true
      if (target.closest('el-chat-messages-feed, el-navigation-panel')) return false
    }
    return Array.from(addedNodes).some(
      node => node instanceof Element && (node.matches(editor) || node.querySelector(editor))
    )
  }

  return (scope: ShadowRoot, enabled: boolean) => {
    const existing = observers.get(scope)
    if (!enabled) {
      existing?.disconnect()
      observers.delete(scope)
      for (const button of scope.querySelectorAll(buttonSelector)) button.remove()
      return
    }
    if (!existing) {
      const observer = new MutationObserver(changes => {
        if (changes.some(touchesEditor)) sync(scope)
      })
      observer.observe(scope, { childList: true, subtree: true })
      observers.set(scope, observer)
    }
    sync(scope)
  }
}
