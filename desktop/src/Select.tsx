import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check } from 'lucide-react'

type Props = React.SelectHTMLAttributes<HTMLSelectElement>

// 原生控件负责标签、表单校验和 change 事件，弹层挂到 body 避免滚动容器裁剪。
export function Select(props: Props) {
  const control = useRef<HTMLSelectElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = useId()
  const [active, setActive] = useState<number | null>(null)
  const open = active !== null && !props.disabled
  const options = open ? Array.from(control.current!.options) : []
  const search = useRef({ text: '', time: 0 })

  function toggle() {
    const field = control.current!
    if (!field.options.length || field.disabled) return
    field.focus({ preventScroll: true })
    setActive(open ? null : field.selectedIndex)
  }

  function choose(index: number) {
    const field = control.current!
    const option = field.options[index]
    if (!option || option.disabled || field.disabled) return
    setActive(null)
    if (field.selectedIndex !== index) {
      field.selectedIndex = index
      field.dispatchEvent(new Event('change', { bubbles: true }))
    }
  }

  useLayoutEffect(() => {
    setActive(null)
  }, [props.disabled, props.value])

  useLayoutEffect(() => {
    if (!open) return
    const field = control.current!
    const panel = menu.current!
    const rect = field.getBoundingClientRect()
    const below = window.innerHeight - rect.bottom - 14
    const above = rect.top - 14
    panel.style.width = Math.min(rect.width, window.innerWidth - 16) + 'px'
    panel.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 8)) + 'px'
    const flip = below < panel.offsetHeight && above > below
    panel.style.maxHeight = Math.min(304, flip ? above : below) + 'px'
    panel.style.top = (flip ? rect.top - panel.offsetHeight - 6 : rect.bottom + 6) + 'px'

    function close() { setActive(null) }
    function outside(event: Event) {
      if (event.target !== field && !panel.contains(event.target as Node)) close()
    }
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('scroll', outside, true)
    return () => {
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('scroll', outside, true)
    }
  }, [open])

  useLayoutEffect(() => {
    if (active !== null) menu.current?.children[active]?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  function keyDown(event: React.KeyboardEvent<HTMLSelectElement>) {
    const { key } = event
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey) return
    if (key === 'Tab') return
    if (key === 'Escape' && !open) return
    if (['Enter', ' ', 'F4', 'Escape'].includes(key) || (event.altKey && key.startsWith('Arrow'))) {
      event.preventDefault()
      event.stopPropagation()
      if (key === 'Escape') setActive(null)
      else if (open && (key === 'Enter' || key === ' ')) choose(active)
      else toggle()
      return
    }
    if (!open) return
    const enabled = options.filter(option => !option.disabled)
    if (!enabled.length) return
    const pos = enabled.findIndex(option => option.index === active)
    const last = enabled.length - 1
    const moves: Record<string, number> = {
      ArrowUp: pos - 1, ArrowDown: pos + 1, Home: 0, End: last,
      PageUp: pos - 8, PageDown: pos + 8,
    }
    if (Object.hasOwn(moves, key)) {
      event.preventDefault()
      setActive(enabled[Math.max(0, Math.min(last, moves[key]))].index)
    } else if (key.length === 1) {
      event.preventDefault()
      const now = Date.now()
      const text = (now - search.current.time < 700 ? search.current.text : '') + key.toLowerCase()
      search.current = { text, time: now }
      const match = enabled.find(option => option.label.toLowerCase().startsWith(text))
      if (match) setActive(match.index)
    }
  }

  return <>
    <select {...props} ref={control} aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={open ? id + '-' + active : undefined}
      onMouseDown={event => event.preventDefault()} onClick={toggle}
      onKeyDown={keyDown} onBlur={() => setActive(null)}/>
    {open && createPortal(
      <div ref={menu} id={id} role="listbox" className="select-menu"
        onMouseDown={event => event.preventDefault()}>
        {options.map(option => <div role="option" key={option.index} id={id + '-' + option.index}
          aria-selected={option.selected} aria-disabled={option.disabled}
          className={active === option.index ? 'highlight' : ''}
          onMouseMove={() => !option.disabled && setActive(option.index)}
          onClick={() => choose(option.index)}>
          <span>{option.label}</span>{option.selected && <Check size={16} aria-hidden/>}
        </div>)}
      </div>, document.body)}
  </>
}
