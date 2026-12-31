/**
 * @file signin.ts
 * @brief Добавляет адрес сервера и кнопку его смены на страницу входа.
 */

/**
 * @brief Следит за появлением и заменой штатной формы, не изменяя её поля.
 * @param changeServer Открывает настройки подключения по команде пользователя.
 * @returns Функция удаления заголовка и наблюдателя перед сменой маршрута.
 */
export function installSignin(changeServer: () => void) {
  const heading = document.createElement('div')
  heading.className = 'elphgram-signin'
  const brand = document.createElement('strong')
  brand.textContent = 'Elphgram Nova'

  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'elphgram-server'
  button.title = 'Сменить сервер'
  const address = document.createElement('span')
  address.textContent = location.origin
  const action = document.createElement('span')
  action.textContent = 'Изменить'
  button.append(address, action)
  button.addEventListener('click', event => {
    if (event.isTrusted) changeServer()
  })
  heading.append(brand, button)

  const observer = new MutationObserver(mount)

  /** @brief Возвращает заголовок перед формой, в том числе при смене этапа входа. */
  function mount() {
    observer.disconnect()
    const wrapper = document.querySelector('.login-block__form-wrapper')
    const form = (wrapper ?? document).querySelector('form')
    if (!form) heading.remove()
    else if (form.previousElementSibling !== heading) {
      // Копия обёртки может содержать копию кнопки без её обработчика.
      if (form.previousElementSibling?.matches('.elphgram-signin')) form.previousElementSibling.remove()
      form.before(heading)
    }

    // Вне самой формы отслеживаем только замену контейнера и его предков.
    const container = wrapper ?? form?.parentElement ?? document.documentElement
    observer.observe(container, { childList: true, subtree: true })
    for (let parent = container.parentElement; parent; parent = parent.parentElement) {
      observer.observe(parent, { childList: true })
    }
  }

  mount()
  return () => {
    observer.disconnect()
    heading.remove()
  }
}
