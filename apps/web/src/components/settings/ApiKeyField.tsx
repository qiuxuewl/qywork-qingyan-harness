import { createEffect, createSignal, on, Show } from 'solid-js'
import { ApiError } from '../../lib/client.ts'
import { client } from '../../lib/store/index.ts'
import { reportConfigWriteError } from './configStore.ts'
import { Field } from './Row.tsx'

/** 取回已保存的 key 的接口路径，与服务端 `api/config.ts` 的 `PROVIDER_KEY_PATH` 一致。 */
const PROVIDER_KEY_PATH = '/api/config/provider-key'

/**
 * 接口的 API Key：输入新值后失焦即保存；已保存的 key 经「显示」按钮取回，显示在输入框中并可复制。
 *
 * 明文不随配置下发（读接口只有 `hasApiKey`），只在点击「显示」时按接口名取回一个，保存在本组件内，
 * 切换接口或点击「隐藏」时清除。经远程访问打开的界面没有「显示」按钮：服务端不向远程访问提供该路径。
 */
export function ApiKeyField(props: {
  /** 接口名。 */
  provider: string
  hasApiKey: boolean
  /** 保存一个新的 key。 */
  onSave: (apiKey: string) => void
}) {
  /** 已取回并显示的 key；没有显示时为 null。 */
  const [shown, setShown] = createSignal<string | null>(null)
  const [copied, setCopied] = createSignal(false)
  let input!: HTMLInputElement

  // 切换到另一个接口时不保留上一个接口的明文。
  createEffect(
    on(
      () => props.provider,
      () => {
        setShown(null)
        setCopied(false)
        if (input) input.value = ''
      },
      { defer: true },
    ),
  )

  const reveal = async () => {
    try {
      const { apiKey } = await client.api<{ apiKey: string }>(PROVIDER_KEY_PATH, {
        method: 'POST',
        body: JSON.stringify({ provider: props.provider }),
      })
      setShown(apiKey)
      input.value = apiKey
    } catch (e) {
      reportConfigWriteError(
        `无法显示 API Key：${e instanceof ApiError || e instanceof Error ? e.message : String(e)}`,
      )
    }
  }
  const hide = () => {
    setShown(null)
    setCopied(false)
    input.value = ''
  }
  const copy = async () => {
    const key = shown()
    if (key === null) return
    await navigator.clipboard.writeText(key)
    setCopied(true)
  }

  return (
    <Field label="API Key">
      <div class="key-field">
        <input
          ref={input}
          type={shown() === null ? 'password' : 'text'}
          aria-label="API Key"
          placeholder={props.hasApiKey ? '已设置（留空则保持不变）' : '未设置'}
          onInput={() => setCopied(false)}
          onBlur={(e) => {
            const value = e.currentTarget.value
            // 留空表示保持原值，因此不发送空串：空串会被视为清除 key。显示出的原值未改动时同样不保存。
            if (!value || value === shown()) return
            props.onSave(value)
            hide()
          }}
        />
        <Show when={props.hasApiKey && client.origin === 'desktop'}>
          <Show
            when={shown() !== null}
            fallback={
              <button class="btn-ghost sm" type="button" onClick={() => void reveal()}>
                显示
              </button>
            }
          >
            <button class="btn-ghost sm" type="button" onClick={() => void copy()}>
              {copied() ? '已复制' : '复制'}
            </button>
            <button class="btn-ghost sm" type="button" onClick={hide}>
              隐藏
            </button>
          </Show>
        </Show>
      </div>
    </Field>
  )
}
