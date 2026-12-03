/**
 * 覆盖 `PromptsSettings.tsx` 与 `DocEditor.tsx`：文件按服务端的顺序列出，修改后保存当前文件，
 * 切换文件时草稿保留，超过字符上限时不能保存，保存失败时显示原因并保留草稿。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

let store: typeof import('../../lib/store/index.ts')
let originalApi: typeof store.client.api

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  store = await import('../../lib/store/index.ts')
  originalApi = store.client.api
})
afterAll(async () => {
  store.client.api = originalApi
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * 直接调用 Solid 注册在元素上的委托处理函数，并把 `currentTarget` 指向该元素：输入的处理函数读取它。
 * 不要改为 `dispatchEvent`：委托监听在组件模块首次求值时注册到全局 `document` 上，
 * 每个测试文件注册各自的 happy-dom 窗口，本文件的 `document` 上不一定有这个监听。
 */
function fire(target: HTMLElement, type: 'click' | 'input') {
  const event = new Event(type, { bubbles: true })
  Object.defineProperty(event, 'currentTarget', { configurable: true, value: target })
  const delegated = (target as unknown as Record<string, ((e: Event) => void) | undefined>)[
    `$$${type}`
  ]
  if (delegated) delegated.call(target, event)
  else target.dispatchEvent(event)
}

function type(area: HTMLTextAreaElement, value: string) {
  area.value = value
  fire(area, 'input')
}

test('修改后保存当前文件；切换文件时草稿保留；超过上限或保存失败时不丢失草稿', async () => {
  const files = [
    { name: 'SOUL.md', content: '' },
    { name: 'AGENTS.md', content: '旧守则' },
    { name: 'SYSTEM_PROMPT.md', content: '' },
  ]
  const puts: { name: string; content: string }[] = []
  let fail = false
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path === '/api/instructions') {
      return { dir: 'C:\\Users\\u\\.qywork', maxChars: 20, files: structuredClone(files) } as T
    }
    const prefix = '/api/instructions/'
    if (path.startsWith(prefix) && init?.method === 'PUT') {
      if (fail) throw new Error('磁盘已满')
      const name = decodeURIComponent(path.slice(prefix.length))
      const content = JSON.parse(String(init.body)).content as string
      puts.push({ name, content })
      return { ok: true } as T
    }
    throw new Error(`unexpected ${path}`)
  }

  const { render } = await import('solid-js/web')
  const { default: PromptsSettings } = await import('./PromptsSettings.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <PromptsSettings />, host)
  try {
    await tick()
    const tabs = () => Array.from(host.querySelectorAll<HTMLButtonElement>('.scope-tab'))
    const area = () => host.querySelector<HTMLTextAreaElement>('textarea.doc-area')!
    const save = () =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '保存')!
    expect(tabs().map((t) => t.textContent)).toEqual(['SOUL.md', 'AGENTS.md', 'SYSTEM_PROMPT.md'])
    expect(host.querySelector('.path-line')?.textContent).toBe('C:\\Users\\u\\.qywork')
    expect(area().value).toBe('')
    expect(save().disabled).toBe(true)

    type(area(), '回答保持简短')
    expect(save().disabled).toBe(false)

    // 切换到另一份文件再切回：草稿仍在，另一份文件显示已保存的正文。
    fire(tabs()[1]!, 'click')
    expect(area().value).toBe('旧守则')
    expect(save().disabled).toBe(true)
    fire(tabs()[0]!, 'click')
    expect(area().value).toBe('回答保持简短')

    // 保存失败：显示原因，草稿保留，仍可再次保存。
    fail = true
    fire(save(), 'click')
    await tick()
    expect(host.querySelector('.doc-error')?.textContent).toContain('磁盘已满')
    expect(area().value).toBe('回答保持简短')
    fail = false
    fire(save(), 'click')
    await tick()
    expect(puts).toEqual([{ name: 'SOUL.md', content: '回答保持简短' }])
    expect(host.querySelector('.doc-error')).toBeNull()
    expect(save().disabled).toBe(true)

    // 超过字符上限：保存按钮不可用，字符数改为警示样式。
    type(area(), 'x'.repeat(21))
    expect(save().disabled).toBe(true)
    expect(host.querySelector('.doc-count')?.classList.contains('bad')).toBe(true)
    expect(host.querySelector('.doc-count')?.textContent).toBe('21 / 20')
  } finally {
    dispose()
    host.remove()
  }
})
