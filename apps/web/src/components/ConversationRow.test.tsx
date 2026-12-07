/**
 * 覆盖 `ConversationRow.tsx` 的删除路径，以及 `Sidebar.tsx` 中承接它的提示区域
 * （`.side-error`）。两种失败语义必须显示在同一处，因此连同侧栏一起挂载测试。
 * 另覆盖重命名输入框的失焦：失焦即提交，Esc 不提交。原始失败形状：手机键盘的「完成」只使输入框失焦，
 * 失焦即取消时输入的名称被丢弃。
 * 另覆盖会话行与项目行（`ProjectRow.tsx`）的右键：打开与 `⋯` 相同的菜单。原始失败形状：在行上按右键没有菜单。
 *
 * 原始失败形状：会话已删除、空间未回收，而界面上没有任何提示。服务端分别返回这两件事
 * （`{ ok: true, reclaimError }`），前端也必须分别处理：会话行照常消失，该提示显示在既有的提示区域中，
 * 不显示为「删除失败」：显示为删除失败会使用户再次删除，第二次请求返回 404。
 *
 * 测试 DOM 在本文件内注册，结束后注销，理由同 `LoadState.test.tsx`。
 *
 * **注册后必须重新调用 `delegateEvents(['click'])`。** Solid 把 `onClick` 编译为事件委托：监听器注册在
 * `document` 上，由编译产物在模块求值时调用一次 `delegateEvents` 完成注册，并把已注册的事件名记录在该
 * `document` 对象上。`App.tsx` 静态导入了 `Sidebar.tsx` → `ConversationRow.tsx`，因此这两个
 * 模块已在 `App.test.tsx` 的 `document` 上求值；该 `document` 被其 `afterAll` 注销之后，
 * 此处 `register()` 创建的是新的 `document`，而模块已缓存，`delegateEvents` 不会再次执行，新文档上没有任何
 * click 监听器，`.click()` 均无响应。重新调用是为了修复测试隔离，不是放宽判据。
 * 经由 `lazy()` 加载的组件（`SidePanel.tsx`、设置页）不受此影响，它们在各自的测试中才首次求值。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ConversationSummary } from '@qywork/core'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'contextmenu'])
})

let dispose: (() => void) | undefined
let restoreApi: (() => void) | undefined

const CONVERSATION: ConversationSummary = {
  id: 'cv_1' as ConversationSummary['id'],
  workspaceId: 'ws_1' as ConversationSummary['workspaceId'],
  title: '删掉这一条',
  provider: 'fake',
  model: 'deepseek-v4-flash',
  cacheGeneration: 0,
  source: null,
  sourceRef: null,
  externalSession: null,
  parentConversationId: null,
  mode: 'auto',
  createdAt: 1,
  updatedAt: 2,
}

beforeEach(async () => {
  const store = await import('../lib/store/index.ts')
  store.setState({ connection: 'ready', conversations: [CONVERSATION], activeConversation: null })
  store.setWorkspace({ id: 'ws_1', root: 'C:\\work', name: 'work' })
})

afterEach(async () => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  restoreApi?.()
  restoreApi = undefined
  const store = await import('../lib/store/index.ts')
  store.setWorkspace(null)
  store.setState({ conversations: [], activeConversation: null })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(done: () => boolean, detail: () => string) {
  for (let i = 0; i < 200; i += 1) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面未在时限内更新：${detail()}`)
}

/** 挂载侧栏需要一份项目清单；删除请求按调用方提供的应答返回，重命名请求的标题记入 `renamed`。 */
async function mountSidebar(onDelete: () => unknown, renamed: string[] = []) {
  const store = await import('../lib/store/index.ts')
  const original = store.client.api
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path: string, init?: RequestInit) => {
    if (path === '/api/workspaces') {
      return {
        workspaces: [
          {
            id: 'ws_1',
            rootPath: 'C:\\work',
            name: 'work',
            lastOpenedAt: 1,
            conversations: 1,
          },
        ],
      }
    }
    if (path.startsWith('/api/conversations/cv_1') && init?.method === 'DELETE') return onDelete()
    if (path.startsWith('/api/conversations/cv_1') && init?.method === 'PATCH') {
      const { title } = JSON.parse(String(init.body)) as { title: string }
      renamed.push(title)
      return { conversation: { ...CONVERSATION, title } }
    }
    throw new Error(`未预期请求：${path}`)
  }
  restoreApi = () => {
    ;(store.client as unknown as { api: typeof original }).api = original
  }

  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  await waitFor(
    () => host.querySelector('.conv-row') !== null,
    () => host.textContent ?? '',
  )
  return host
}

/** 菜单中名为「删除」的菜单项。 */
function deleteItem(host: HTMLElement): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === '删除',
  )
}

/** 依次执行「⋯ → 删除 → 确认」。 */
async function confirmDelete(host: HTMLElement) {
  host.querySelector<HTMLButtonElement>('.conv-more')?.click()
  await waitFor(
    () => deleteItem(host) !== undefined,
    () => '菜单未展开',
  )
  deleteItem(host)?.click()
  await waitFor(
    () => host.querySelector('.confirm-actions .btn-primary') !== null,
    () => '确认框未显示',
  )
  host.querySelector<HTMLButtonElement>('.confirm-actions .btn-primary')?.click()
}

describe('删除确认中的目标会话', () => {
  test.each([
    '待删除的会话',
    '',
    `https://example.com/${'long-title-'.repeat(30)}标题末尾`,
    '<img src=x onerror=alert(1)> & "带引号的标题"',
  ])('右键删除未打开的会话时显示完整标题，取消不删除：%s', async (title) => {
    let deleted = 0
    const host = await mountSidebar(() => {
      deleted += 1
      return { ok: true }
    })
    const store = await import('../lib/store/index.ts')
    store.setState({
      conversations: [
        { ...CONVERSATION, title },
        {
          ...CONVERSATION,
          id: 'cv_current' as ConversationSummary['id'],
          title: '当前打开的另一条会话',
        },
      ],
      activeConversation: 'cv_current',
    })
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 2,
      () => host.textContent ?? '',
    )
    host
      .querySelector('.conv-open')
      ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await waitFor(
      () => deleteItem(host) !== undefined,
      () => '右键菜单未展开',
    )
    deleteItem(host)?.click()
    await waitFor(
      () => host.querySelector('[role="alertdialog"]') !== null,
      () => '确认框未显示',
    )
    const dialog = host.querySelector('[role="alertdialog"]')!
    const expected = `删除会话「${title || '新对话'}」？`
    expect(dialog.querySelector('.confirm-title')?.textContent).toBe(expected)
    expect(dialog.getAttribute('aria-label')).toBe(expected)
    expect(dialog.querySelector('img')).toBeNull()
    expect(deleted).toBe(0)
    expect(store.state.activeConversation).toBe('cv_current')

    dialog.querySelector<HTMLButtonElement>('.btn-ghost')!.click()
    expect(host.querySelector('[role="alertdialog"]')).toBeNull()
    expect(deleted).toBe(0)
    expect(host.querySelectorAll('.conv-row')).toHaveLength(2)
  })
})

test('新建工作区：按钮、弹窗标题与无障碍名称一致', async () => {
  const host = await mountSidebar(() => ({ ok: true }))
  const entry = host.querySelector<HTMLButtonElement>('.new-work')!
  expect(entry.textContent?.trim()).toBe('新建工作区')
  entry.click()
  await waitFor(
    () => host.querySelector('.new-project') !== null,
    () => '新建工作区弹窗未显示',
  )
  const dialog = host.querySelector('.new-project')!
  expect(dialog.getAttribute('aria-label')).toBe('新建工作区')
  expect(dialog.querySelector('.confirm-title')?.textContent).toBe('新建工作区')
  dialog.querySelector<HTMLButtonElement>('.btn-ghost')!.click()
  expect(host.querySelector('.new-project')).toBeNull()
})

describe('删除会话的两种失败语义', () => {
  test('会话已删除但空间未回收：行照常消失，提示显示在侧栏既有的提示区域中', async () => {
    const host = await mountSidebar(() => ({
      ok: true,
      reclaimError: '正文回收失败：database is locked',
    }))
    await confirmDelete(host)

    await waitFor(
      () => host.querySelector('.side-error') !== null,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.side-error')?.textContent).toBe('正文回收失败：database is locked')
    // 会话已删除：该提示不是「删除失败」，再点击一次只会得到 404。
    expect(host.querySelectorAll('.conv-row').length).toBe(0)
  })

  test('删除本身失败：同一提示区域显示原文，会话行保留', async () => {
    const { ApiError } = await import('../lib/client.ts')
    const host = await mountSidebar(() => {
      throw new ApiError(
        404,
        '/api/conversations/cv_1',
        '{"error":"conversation not found","message":"会话不存在"}',
      )
    })
    await confirmDelete(host)

    await waitFor(
      () => host.querySelector('.side-error') !== null,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.side-error')?.textContent).toBe('会话不存在')
    expect(host.querySelectorAll('.conv-row').length).toBe(1)
  })

  test('回收也成功时不显示任何提示', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    await confirmDelete(host)

    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 0,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.side-error')).toBeNull()
  })
})

describe('在行上按右键', () => {
  const rightClick = (el: Element | null) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    el?.dispatchEvent(event)
    return event
  }
  const items = (host: HTMLElement, menu: string) =>
    [...host.querySelectorAll(`${menu} [role="menuitem"]`)].map((i) => i.textContent?.trim())

  test('会话行：打开与 ⋯ 相同的菜单，不显示系统菜单', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    const event = rightClick(host.querySelector('.conv-open'))
    await waitFor(
      () => deleteItem(host) !== undefined,
      () => '菜单未展开',
    )
    expect(event.defaultPrevented).toBe(true)
    expect(items(host, '.conv-menu')).toEqual(['重命名', '归档', '删除'])
    expect(host.querySelector('.conv-more')?.getAttribute('aria-expanded')).toBe('true')
    // 只打开被点击的一行的菜单。
    expect(host.querySelector('.project-menu')).toBeNull()
  })

  test('项目行：打开与 ⋯ 相同的菜单', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    const event = rightClick(host.querySelector('.project-open'))
    await waitFor(
      () => host.querySelector('.project-menu') !== null,
      () => '菜单未展开',
    )
    expect(event.defaultPrevented).toBe(true)
    expect(host.querySelector('.project-more')?.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.conv-menu')).toBeNull()
  })

  test('重命名期间不打开菜单，保留输入框的系统菜单', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    rightClick(host.querySelector('.conv-open'))
    await waitFor(
      () => host.querySelector('.conv-menu') !== null,
      () => '菜单未展开',
    )
    ;[...host.querySelectorAll<HTMLButtonElement>('.conv-menu [role="menuitem"]')]
      .find((item) => item.textContent?.trim() === '重命名')
      ?.click()
    await waitFor(
      () => host.querySelector('.conv-rename') !== null,
      () => '输入框未显示',
    )
    const event = rightClick(host.querySelector('.conv-rename'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(event.defaultPrevented).toBe(false)
    expect(host.querySelector('.conv-menu')).toBeNull()
  })
})

describe('重命名输入框的失焦', () => {
  async function startRename(renamed: string[]) {
    const host = await mountSidebar(() => ({ ok: true }), renamed)
    host.querySelector<HTMLButtonElement>('.conv-more')?.click()
    await waitFor(
      () => host.querySelector('[role="menuitem"]') !== null,
      () => '菜单未展开',
    )
    ;[...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.trim() === '重命名')
      ?.click()
    await waitFor(
      () => host.querySelector('.conv-rename') !== null,
      () => '输入框未显示',
    )
    const input = host.querySelector<HTMLInputElement>('.conv-rename')!
    input.value = '新的标题'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return { host, input }
  }

  test('失焦即提交输入的标题', async () => {
    const renamed: string[] = []
    const { input } = await startRename(renamed)
    input.dispatchEvent(new FocusEvent('blur'))
    await waitFor(
      () => renamed.length === 1,
      () => JSON.stringify(renamed),
    )
    expect(renamed).toEqual(['新的标题'])
  })

  test('按 Esc 取消后，输入框移除时的失焦不提交', async () => {
    const renamed: string[] = []
    const { host, input } = await startRename(renamed)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    input.dispatchEvent(new FocusEvent('blur'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(renamed).toEqual([])
    expect(host.querySelector('.conv-rename')).toBeNull()
  })
})
