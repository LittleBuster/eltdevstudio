// Keep focus on the combobox. Arrow keys preview an option without requesting
// a new guest resolution until the user confirms the choice.
export function listbox(button: HTMLButtonElement, closeMenus: () => void) {
  const menu = document.getElementById(button.getAttribute('aria-controls')!)!
  const label = button.querySelector('span')!
  let options: HTMLElement[] = []
  let current = 0
  let search = ''
  let lastKey = 0

  function close() {
    if (menu.hidden) return
    menu.hidden = true
    button.setAttribute('aria-expanded', 'false')
    button.removeAttribute('aria-activedescendant')
    options[current].classList.remove('highlight')
    search = ''
  }
  function set(value: string, fallback = '') {
    if (button.disabled) close()
    button.value = value
    const selected = options.find((option) => option.dataset.value === value)
    const text = selected?.dataset.label ?? selected?.textContent ?? fallback
    if (label.textContent !== text) label.textContent = text
    for (const option of options) option.setAttribute('aria-selected', String(option === selected))
  }
  function highlight(index: number) {
    options[current].classList.remove('highlight')
    current = Math.max(0, Math.min(index, options.length - 1))
    const item = options[current]
    item.classList.add('highlight')
    button.setAttribute('aria-activedescendant', item.id)
    if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop
    const bottom = item.offsetTop + item.offsetHeight
    if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight
  }
  function open() {
    if (!options.length) return
    closeMenus()
    button.focus({ preventScroll: true })
    button.setAttribute('aria-expanded', 'true')
    menu.hidden = false
    highlight(options.findIndex((option) => option.dataset.value === button.value))
  }
  function choose(index: number) {
    close()
    set(options[index].dataset.value!)
    button.dispatchEvent(new Event('change'))
  }

  function refresh() {
    close()
    current = 0
    options = Array.from(menu.querySelectorAll<HTMLElement>('[role=option]'))
    options.forEach((option, index) => {
      option.id = button.id + '-option-' + index
      option.onpointermove = () => {
        if (current !== index) highlight(index)
      }
      option.onclick = () => choose(index)
    })
  }
  refresh()
  menu.onmousedown = (e) => e.preventDefault()
  button.onclick = () => (menu.hidden ? open() : close())
  button.onblur = close
  button.onkeydown = (e) => {
    if (!options.length || e.metaKey || e.ctrlKey || e.altKey) return
    const key = e.key
    if (key === 'Escape' && !menu.hidden) {
      close()
    } else if (key === 'Enter' || key === ' ') {
      if (!e.repeat) menu.hidden ? open() : choose(current)
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (menu.hidden) open()
      else highlight(current + (key === 'ArrowDown' ? 1 : -1))
    } else if (key === 'Home' || key === 'End') {
      if (menu.hidden) open()
      highlight(key === 'Home' ? 0 : options.length - 1)
    } else if (key.length === 1) {
      if (menu.hidden) open()
      search = (e.timeStamp - lastKey < 600 ? search : '') + key.toLowerCase()
      lastKey = e.timeStamp
      const match = options.findIndex((item) => item.textContent?.toLowerCase().startsWith(search))
      if (match >= 0) highlight(match)
    } else return
    e.preventDefault()
  }
  return { set, close, refresh }
}
