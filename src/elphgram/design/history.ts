/**
 * @file history.ts
 * @brief Стабилизирует прокрутку виртуальной истории сообщений.
 */

/** @brief Список и ресурсы одного активного жеста прокрутки. */
interface Tracking {
  /** Область прокрутки, в которой начался жест. */
  list: HTMLElement
  /** Виртуальный контейнер строк с уточняемыми размерами. */
  inner: HTMLElement
  /** Снимает обработчики и наблюдатели по завершении жеста. */
  events: AbortController
}

/**
 * @brief Компенсирует обратный сдвиг сообщения при уточнении высоты строк.
 * @param root Корень документа, получающий события колеса от активных чатов.
 * @returns Функция включения или отключения коррекции.
 */
export function createHistory(root: HTMLElement) {
  let active: Tracking | null = null
  let timeout: number | undefined

  function stop() {
    if (!active) return
    clearTimeout(timeout)
    active.events.abort()
    active = null
  }

  /**
   * @brief Выбирает видимую строку и отслеживает её в течение жеста.
   * @param list Прокручиваемая область чата.
   * @param inner Контейнер виртуальных строк.
   */
  function follow(list: HTMLElement, inner: HTMLElement) {
    const events = new AbortController()
    const options = { capture: true, passive: true, signal: events.signal }
    let row: HTMLElement | null = null
    let y = 0
    let height: string
    let transform: string | undefined
    let frameId: number | undefined

    // Уточнения высот двух строк могут взаимно компенсироваться. Тогда меняется
    // только transform опорной строки, а размер всего списка остаётся прежним.
    const position = new MutationObserver(schedule)
    const size = new ResizeObserver(schedule)

    /** @brief Объединяет уведомления о прокрутке, размере и смещении в одном кадре. */
    function schedule() {
      if (frameId === undefined) frameId = requestAnimationFrame(measure)
    }

    /** @brief Сравнивает положение той же строки до и после обновления разметки. */
    function measure() {
      frameId = undefined
      if (active?.inner !== inner) return
      if (!inner.isConnected || !list.contains(inner) || list.classList.contains('scroll-container_hidden')) {
        stop()
        return
      }
      const frame = list.getBoundingClientRect()
      const nextHeight = inner.style.height
      const previous = row
      if (row?.parentElement === inner) {
        const rect = row.getBoundingClientRect()
        const moved = nextHeight !== height || row.style.transform !== transform
        const reversal = y - rect.top
        // Сохраняем полную поправку Nova при подгрузке страницы, вычитая
        // только небольшой остаток, направленный против жеста.
        if (
          moved &&
          reversal > 1 &&
          reversal <= 64 &&
          rect.bottom > frame.top &&
          rect.top < frame.bottom &&
          list.scrollTop >= reversal
        ) {
          list.scrollTop -= reversal
          y = rect.top + reversal
        } else {
          y = rect.top
        }
        if (y > frame.top + frame.height * 0.65 || rect.bottom < frame.top) row = null
      } else {
        row = null
      }
      if (!row) {
        for (const candidate of inner.querySelectorAll<HTMLElement>(
          ':scope > .msg-wrap:not(.msg-wrap_overlay)'
        )) {
          const rect = candidate.getBoundingClientRect()
          if (rect.top >= frame.bottom) break
          if (rect.bottom <= frame.top + frame.height * 0.25) continue
          row = candidate
          y = rect.top
          break
        }
      }
      if (previous !== row) {
        position.disconnect()
        if (row) position.observe(row, { attributes: true, attributeFilter: ['style'] })
      }
      height = nextHeight
      transform = row?.style.transform
    }

    active = { list, inner, events }
    events.signal.addEventListener(
      'abort',
      () => {
        position.disconnect()
        size.disconnect()
        if (frameId !== undefined) cancelAnimationFrame(frameId)
      },
      { once: true }
    )
    size.observe(inner)
    list.addEventListener('scroll', schedule, options)
    for (const name of ['pointerdown', 'keydown', 'resize', 'blur']) {
      window.addEventListener(name, stop, options)
    }
    measure()
  }

  /**
   * @brief Ограничивает время коррекции жестом вверх в одном чате.
   * @param event Событие трекпада или колеса мыши.
   */
  function wheel(event: WheelEvent) {
    if (event.ctrlKey || event.metaKey || event.deltaY >= 0 || Math.abs(event.deltaX) > -event.deltaY) {
      stop()
      return
    }
    const list = event
      .composedPath()
      .find(
        (node): node is HTMLElement =>
          node instanceof HTMLElement && node.matches('el-chat-messages-feed .scroll-container')
      )
    if (active && (list !== active.list || !active.inner.isConnected || !active.list.contains(active.inner)))
      stop()
    const scope = list?.getRootNode()
    if (!list || !(scope instanceof ShadowRoot) || scope.host.localName !== 'el-main') return
    if (!active) {
      const inner = list.querySelector<HTMLElement>('.virtual-inner')
      if (!inner) return
      follow(list, inner)
    }
    clearTimeout(timeout)
    timeout = window.setTimeout(stop, 250)
  }

  return (enabled: boolean) => {
    stop()
    root.removeEventListener('wheel', wheel, true)
    if (enabled) root.addEventListener('wheel', wheel, { capture: true, passive: true })
  }
}
