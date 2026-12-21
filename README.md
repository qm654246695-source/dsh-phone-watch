# dsh-phone-watch

盯着一台连着电脑的安卓手机：微信 / QQ 上有新消息时叫醒指定的 DSH 会话，再把会话的回复通过 ADB 发回手机。

> 作者：欧鲸鲸 (Oukiki) · MIT License · v0.2.1

## 它做什么

判断交给本地代码（不花 token），只有检测到新消息才通过 `sessionController.prompt` 唤醒会话（花一次模型调用）：

1. 每隔 `PW_INTERVAL`（默认 15 秒）用 `adb shell dumpsys activity activities` 看前台是不是微信或 QQ。
2. 是的话用 `uiautomator dump` 抓屏幕文字，按屏幕区域过滤掉标题栏、输入框和自己发的消息，只留对方发来的内容。
3. 用「上一次文字的末尾后缀」当锚点做增量比对，找出新消息（处理聊天列表滚动、重复短句）。
4. 有新增且冷却时间已过 → 把消息投递给指定的 DSH 会话（`sessionController.prompt`）。
5. 等会话产出正文 → 取最后一条 assistant 文本，清洗成一句 → 通过 ADB 发回手机当前聊天。
6. 单个手机聊天会话累计到 `PW_MAX_PER_SESSION` 条时，自动轮换到 `-2`、`-3`… 的新会话。

日志落盘在 `~/.dsh/phone-watch.log`，会话计数保存在 `~/.dsh/phone-watch-state.json`。

## 环境要求

- Windows（已在 Windows + DSH 上实测；Linux/macOS 理论上同理但未验证）
- Node.js（随 DSH 环境即可；源码只使用 Node 内置模块）
- Android `adb`：加入 PATH，或用 `PW_ADB` 指定完整路径
- 安卓手机开启 USB 调试并授权电脑；能运行 `uiautomator dump`
- 微信或 QQ，并且停在聊天页上（本插件只读**当前前台**的聊天）
- 发送回复需要：
  - 手机安装 **ADBKeyboard** 并启用其输入法（插件会在发消息前临时切换、发完切回）
  - 无障碍中继 App `com.dsh.a11yrelay`（可选；用于 `clickclass` / `clicktext` 广播点击。部分系统上 `input tap` 只能移动朗读焦点、点不动控件；没有该 App 时发送可能失败）

## 安装

```powershell
dsh plugin --profile desktop add "https://github.com/qm654246695-source/dsh-phone-watch"
# 安装后完整重启一次 DSH
```

也可以从本地目录安装（开发时）：

```powershell
dsh plugin --profile desktop add "link:<path-to-dsh-phone-watch>"
```

## 配置（环境变量）

全部可选，但至少让插件知道要用哪个会话——默认会使用 `phone-watch-chat`。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PW_SESSION` | （空） | 兼容用的目标会话 id；`PW_CHAT_SESSION` 为空时回退到它 |
| `PW_CHAT_SESSION` | `phone-watch-chat` | 手机聊天专用会话 id；设为空字符串则回退 `PW_SESSION` |
| `PW_CHAT_TITLE` | `手机聊天` | 该会话的显示名 |
| `PW_CHAT_CWD` | 当前进程工作目录 | 手机聊天会话的工作目录 |
| `PW_PERSONA` | 内置通用提示词 | 每条消息附带的人设/回复规则；默认要求「只写要发出去的那一句，不回就写“不回”」 |
| `PW_INTERVAL` | `15000` | 轮询间隔（毫秒） |
| `PW_COOLDOWN` | `15000` | 两次叫醒之间的最短间隔（毫秒）；冷却期消息会攒着不丢 |
| `PW_MAX_PER_SESSION` | `200` | 单个会话累计多少条消息后轮换下一个会话 |
| `PW_WAIT_MS` | `180000` | 等会话回复的上限（毫秒） |
| `PW_ADB` | `adb` | adb 可执行文件路径 |
| `PW_SERIAL` | （空） | 设备序列号；只有一台设备时留空即可，多台设备时填 `adb devices` 里的值 |

> 提示：不同品牌的输入框/发送按钮位置不一样。`lib/send.mjs` 顶部的 `INPUT_TAP` / `SEND_TAP` 是 720×1600 测试机上的兜底坐标，换机型时请按 `wm size` 与界面 dump 调整；代码会优先从控件树查找输入框和“发送”按钮。

## 安全与隐私

- 本插件没有外部网络请求、没有内置密钥；只调用本机 `adb` 与 DSH 的 `sessionController`。
- **聊天内容会进入你指定的 DSH 会话**，被发送给该会话使用的模型。请不要把不信任的会话/模型配给它。
- 日志会把最近出现的消息片段写入 `~/.dsh/phone-watch.log`，注意本机文件权限与清理。
- 设备序列号、会话 id、工作目录等私人值一律通过环境变量配置，不要写进提交的代码。

## 已知限制

1. 只看前台应用：微信或 QQ 必须在聊天页，且插件靠「有没有 EditText」区分聊天页与列表页。
2. 发送依赖手机仍停在聊天页；切走了就跳过，不会盲点。
3. 发送需要 ADBKeyboard 可切换；部分设备还需要无障碍中继 App（见上）。
4. 模型有时只在 reasoning 里想、正文为空，此时无法发送，日志会写「没有正文可发」。
5. 同一台手机同一时间建议只给一个 agent 用。
6. `ctx.on('dispose')` 的清理仅清除定时器；DSH 进程退出时定时器随进程结束。

## 踩过的坑（都来自实际调试）

1. **`create()` 建的会话没有工作区人设**：不会自动注入 `AGENTS.md`，所以每条 prompt 前面都附带 `PERSONA`。
2. **模型容易只写 reasoning 不写正文**：prompt 必须明确「只写那一句」。
3. **模型会输出「主推/备选」格式**：`cleanReply` 会识别并只取主推段落。
4. **冷却期直接 return 会永久丢消息**：比对基线已前进；改用 `pending` 攒着，冷却结束再发。
5. **微信列表页和聊天页 activity 同名**：靠屏幕里有没有 `EditText` 判断在不在聊天中。
6. **区分消息是谁发的不能只看右边界**：长消息的对方气泡右缘也会超过屏宽 70%，会被误判成自己发的而漏掉。改用左右边距比较：`屏宽 - x2 < x1` 才是自己发的（气泡靠右停）。
7. **`ADB_INPUT_TEXT` 可能广播成功但字不进去**：发送只走 `ADB_INPUT_B64`。
8. **等待回复不能只看 `wait()`**：`prompt` 返回后会话可能还没开始跑，`wait()` 遇到 idle 会立刻返回空；先轮询 `state().running` 再 wait，拿不到正文短等重试。
9. **尾锚点遇到重复短句会吞消息**：用最多 4 条文字组成的最长后缀匹配，并取最靠前的位置；宁可重复提醒，不能漏。
10. **插件日志必须落盘**：宿主里看不到 console；`tick` 的 catch、进入/离开聊天页都写日志，否则「没日志」分不清是没消息还是挂了。
11. **输入框下界别写死百分比**：以 `EditText` 的顶边作为聊天内容的下界，避免贴着输入框的最新消息被裁掉。

## 目录

```
dsh-phone-watch/
├─ package.json
├─ cordis.patch.yml
├─ README.md
├─ LICENSE
└─ lib/
   ├─ index.js      # DSH 插件入口：轮询、去重、叫醒、轮换
   ├─ detect.mjs    # 读屏/过滤/增量文本（可单独 node detect.mjs 调试）
   └─ send.mjs      # 清洗回复、ADBKeyboard 发送与自检
```

## License

MIT © 2026 欧鲸鲸 (Oukiki)
