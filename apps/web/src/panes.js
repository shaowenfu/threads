// Keep the user's preferred proportions, even while a narrow window clamps them.
export function setupPanes(app) {
  const handles = [...app.querySelectorAll('.splitter')]
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max))
  const preferences = {}
  function layout() {
    const width = app.clientWidth
    if (width <= 900) return
    const visible = handles.map(handle => handle.getClientRects().length > 0)
    const min = [190, 272]
    const defaults = width > 1100 ? [clamp(width*.173,216,286),clamp(width*.24,292,460)] : [202,275]
    const expanded = app.classList.contains('expanded')
    const space = width - 396
    const sizes = handles.map(({dataset:{side}},i) => {
      const preferred = preferences[side] * width || defaults[i]
      return visible[i] ? clamp(i && expanded ? width*.51 : preferred, min[i], space - (visible[1-i] ? min[1-i] : 0)) : 0
    })
    if (sizes[0] + sizes[1] > space) sizes[1] = space - sizes[0]
    handles.forEach((handle,i) => {
      app.style.setProperty('--pane-' + handle.dataset.side, sizes[i] + 'px')
      handle.setAttribute('aria-valuemin', min[i])
      handle.setAttribute('aria-valuemax', Math.floor(space - sizes[1-i]))
      handle.setAttribute('aria-valuenow', Math.round(sizes[i]))
    })
  }
  handles.forEach((handle,i) => {
    const side = handle.dataset.side
    const key = 'threads:pane:' + side
    const saved = Number(localStorage.getItem(key))
    if (saved > 0 && saved < 1) preferences[side] = saved
    const measure = () => document.getElementById(handle.getAttribute('aria-controls')).getBoundingClientRect().width
    function resize(value) {
      if (app.classList.contains('expanded')) {
        app.classList.remove('expanded')
        const icon = app.querySelector('[data-action=expand] use')
        icon?.setAttribute('href','/icons.svg#expand')
        layout()
      }
      if (value === null) {
        delete preferences[side]
        localStorage.removeItem(key)
      } else {
        preferences[side] = clamp(value, Number(handle.getAttribute('aria-valuemin')), Number(handle.getAttribute('aria-valuemax'))) / app.clientWidth
      }
      layout()
    }
    function save() {
      if (preferences[side]) localStorage.setItem(key, preferences[side])
    }
    let start
    handle.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !e.isPrimary) return
      handle.setPointerCapture(e.pointerId)
      start = {x:e.clientX, width:measure()}
      app.classList.add('resizing')
    })
    handle.addEventListener('pointermove', e => {
      if (start && handle.hasPointerCapture(e.pointerId)) resize(start.width + (e.clientX-start.x)*(i ? -1 : 1))
    })
    handle.addEventListener('lostpointercapture', () => {
      start = null
      app.classList.remove('resizing')
      save()
    })
    handle.addEventListener('dblclick', () => resize(null))
    handle.addEventListener('keydown', e => {
      if (!['ArrowLeft','ArrowRight','Home'].includes(e.key)) return
      e.preventDefault()
      const step = (e.key === 'ArrowRight' ? 1 : -1) * (i ? -1 : 1) * (e.shiftKey ? 48 : 12)
      resize(e.key === 'Home' ? null : measure() + step)
      save()
    })
  })
  new ResizeObserver(layout).observe(app)
  new MutationObserver(layout).observe(app,{attributes:true,attributeFilter:['class']})
  layout()
}
