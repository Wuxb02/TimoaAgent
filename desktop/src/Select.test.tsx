// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Select } from './Select'

afterEach(cleanup)

function setup() {
  const change = vi.fn()
  render(<label>API 风格<Select defaultValue="chat" onChange={change}>
    <option value="chat">Chat Completions</option>
    <option disabled value="disabled">不可选</option>
    <option value="responses">Responses</option>
  </Select></label>)
  const field = screen.getByLabelText('API 风格') as HTMLSelectElement
  return { field, change }
}

it('阻止系统菜单，点击选项只触发一次更改', () => {
  const { field, change } = setup()
  expect(fireEvent.mouseDown(field)).toBe(false)
  fireEvent.click(field)
  const popup = within(screen.getByRole('listbox'))
  fireEvent.click(popup.getByText('不可选'))
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(popup.getByText('Responses'))
  expect(change).toHaveBeenCalledTimes(1)
  expect(field.value).toBe('responses')
  expect(screen.queryByRole('listbox')).toBeNull()
})

it('方向键跳过禁用项，取消不改变值，回车确认', () => {
  const { field, change } = setup()
  const press = (key: string) => fireEvent.keyDown(field, { key })
  press(' ')
  press('ArrowDown')
  press('Escape')
  expect(change).not.toHaveBeenCalled()
  press('Enter')
  press('ArrowDown')
  press('Enter')
  expect(field.value).toBe('responses')
  fireEvent.click(field)
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('listbox')).toBeNull()
})
