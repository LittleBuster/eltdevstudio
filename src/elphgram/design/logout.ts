/**
 * @file logout.ts
 * @brief Открывает штатное подтверждение выхода из учётной записи Nova.
 */
const profileAction = 'app-user-profile .logout-menu-item'

/**
 * @brief Проверяет, управляет ли модальное окно вводом с клавиатуры.
 * @param scope Документ или теневое дерево чата.
 * @returns true, если есть открытый диалог или видимый модальный элемент.
 */
export function hasModal(scope: Document | ShadowRoot = document) {
  for (const modal of scope.querySelectorAll('dialog[open], [aria-modal="true"]')) {
    if (modal.checkVisibility({ checkVisibilityCSS: true })) return true
  }
  return false
}

/**
 * @brief Проверяет, не перекрыт ли пункт выхода в раскрытом профиле.
 * @returns Доступный пункт меню или undefined.
 */
function visibleLogout() {
  for (const item of document.querySelectorAll<HTMLElement>(profileAction)) {
    if (!item.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
    const box = item.getBoundingClientRect()
    if (
      box.width &&
      box.height &&
      item.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    ) {
      return item
    }
  }
  return undefined
}

/**
 * @brief Готовит запрос на выход, оставляя подтверждение пользователю.
 * @param onUnavailable Уведомляет, что пункт выхода не найден.
 * @returns Асинхронный обработчик пользовательской команды.
 */
export function createLogout(onUnavailable: () => void) {
  let opening = false
  return async () => {
    if (opening || hasModal()) return
    opening = true
    try {
      // Let the initiating click finish before opening a dropdown, otherwise
      // Nova can interpret it as an outside click.
      await new Promise(requestAnimationFrame)
      let item = visibleLogout()
      if (!item) {
        const menu = document
          .querySelector('app-chat-container el-main')
          ?.shadowRoot?.querySelector<HTMLButtonElement>('.mac-menu')
        if (menu?.getAttribute('aria-expanded') === 'false') menu.click()
        const avatar = document.querySelector<HTMLElement>(
          'app-sidebar .sidebar__section-avatar > app-contact-avatar'
        )
        if (!avatar?.checkVisibility({ checkVisibilityCSS: true })) return onUnavailable()
        avatar.scrollIntoView({ block: 'nearest' })
        avatar.click()
        // The dropdown is mounted outside the sidebar and can animate in.
        for (let attempt = 0; attempt < 25 && !item; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 40))
          item = visibleLogout()
        }
      }
      if (!item) return onUnavailable()
      item.click()
      document.querySelector<HTMLButtonElement>('app-sidebar [data-mac-open] .mac-dismiss')?.click()
    } finally {
      opening = false
    }
  }
}
