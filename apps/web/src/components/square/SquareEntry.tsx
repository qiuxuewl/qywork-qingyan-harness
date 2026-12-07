import { Show } from 'solid-js'
import { cloudState } from '../../lib/store/cloud.ts'
import { setAccountOpen } from '../../lib/store/index.ts'
import { setSquareOpen, squareOpen } from '../../lib/store/square.ts'
import { IconGrid } from '../Icons.tsx'

/**
 * 左栏底部的创作广场入口：未配置云端服务、或账号状态尚未取得时不出现。尚未取得时按未配置处理：
 * 按已配置处理时，未配置云端服务的安装每次启动都先显示入口再消失。
 * 未登录时点击打开登录窗口。
 */
export function SquareEntry() {
  return (
    <Show when={cloudState() !== null && cloudState()?.state !== 'unavailable'}>
      <li>
        <button
          class="nav-item"
          classList={{ active: squareOpen() }}
          type="button"
          onClick={() =>
            cloudState()?.state === 'signed_out' ? setAccountOpen(true) : setSquareOpen(true)
          }
        >
          <IconGrid size={15} />
          创作广场
        </button>
      </li>
    </Show>
  )
}
