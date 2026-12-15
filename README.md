# dsh-speaker-hail（喇叭喊人）

DSH 用户插件 / bundle：给模型两个工具 —— **`call_user`**（让电脑用扬声器把一句话大声念出来，把你从别处喊回来）和 **`stop_hailing`**（你回应之后立刻停掉喊话）。

用于你不在屏幕前的时候：长任务跑完了、模型卡在等你拍板、或者有重要的事要马上告诉你。

仓库：<https://github.com/lx00924-lx/dsh-speaker-hail>

> 插件 `package.json` 的 `name` 是 `@local/speaker-hail`（沿用本地安装时的包名），仓库名是 `dsh-speaker-hail`。

## 它做什么

- 用 Windows 自带的 `System.Speech.Synthesis` 语音合成，**从电脑扬声器把 `message` 念出来**；
- 可以按轮反复喊：`rounds` 轮，每轮之间停 `intervalSeconds` 秒；
- 第一轮**同步**念完（确认真的出声了才返回），其余轮次**在后台继续** —— 模型立刻恢复自由，能收到你的新消息；
- 你一回应，模型就可以调 `stop_hailing` 把后台的喊话立刻掐断（新的一次 `call_user` 也会先停掉上一串）；
- 可选先响一声提示音（`chime`）、每轮重复多遍（`repeat`）、自定义语音 / 语速 / 音量 / 最大字数。

## 两个工具

### `call_user`

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `message` | string | 是 | 要念出来的话，一两句短句，不超过 `maxChars`（默认 400 字符） |
| `repeat` | integer | 否 | 每轮里重复念几遍，1–5，默认 1 |
| `rounds` | integer | 否 | 一共喊几轮，1–9999，默认 3；要「一直喊到我有反应」就传大一点（比如 9999） |
| `intervalSeconds` | integer | 否 | 两轮之间隔几秒，3–300，默认 3 |

返回 `spoken` / `repeats` / `rounds` / `spokenRounds` / `hailing` / `volume` / `voice` / `durationMs`；`hailing: true` 表示后台还有轮次在跑。

### `stop_hailing`

无参数。用户有任何回应（「听见了」「停了」「行了」）时调用，立刻终止 `call_user` 在后台跑的那串喊话。
返回 `wasRunning`（当时是否在喊）、`message`、`roundsSpoken`、`roundsPlanned`、`elapsedMs`。

## 配置

默认配置在仓库的 `cordis.patch.yml` 里（作为 bundle 的 patch 插入 `id: speaker-hail` 那一行）：

```yaml
- insert:
    - id: speaker-hail
      name: '@local/speaker-hail'
      config:
        voice: auto
        rate: -1
        volume: 100
        repeat: 1
        chime: true
        maxChars: 400
```

| 键 | 默认 | 说明 |
| :--- | :--- | :--- |
| `voice` | `auto` | `auto` = 优先挑已安装的中文语音；也可以写语音全名（见 Windows「语音」设置） |
| `rate` | `-1` | 语速，-10 ~ 10 |
| `volume` | `100` | 音量，0 ~ 100 |
| `repeat` | `1` | `call_user` 默认每轮念几遍，1 ~ 5 |
| `chime` | `true` | 每次喊话前先响一声系统提示音（Asterisk） |
| `maxChars` | `400` | 一句话上限，20 ~ 2000 字符 |
| `rounds` | `3` | `call_user` 默认轮数，1 ~ 9999 |
| `intervalSeconds` | `3` | 默认轮间隔，3 ~ 300 秒 |
| `shellPath` | 空 | 可选，指定 PowerShell 可执行文件 |

想改默认值：在 profile 的 `cordis.patch.yml` 里按 id `speaker-hail` 覆盖 `config`，或直接改本插件自带的 `cordis.patch.yml`，然后重启 DSH。

## 环境要求

- **Windows**（用到 `System.Speech.Synthesis`，通过 PowerShell 调用）；
- PowerShell 5.1 或 PowerShell 7（依次尝试 `powershell.exe`、`pwsh.exe`、`pwsh`）；
- 系统里装有至少一个 TTS 语音（中文语音可选，没有的话会退回系统默认语音）。

## 安装

本插件是 **bundle**（`package.json` 的 `dsh.bundle.patch` 指向 `./cordis.patch.yml`，会被宿主当作 bundle patch 层加载）。

1. 获取本仓库（`git clone https://github.com/lx00924-lx/dsh-speaker-hail <目录>`，也可以直接放到
   `~/.dsh/user-plugins-group/plugins/speaker-hail`）。
2. 注册依赖（两种都行）：
   ```powershell
   dsh plugin --profile web add github:lx00924-lx/dsh-speaker-hail
   # 或本地目录：
   dsh plugin --profile web add link:<本目录绝对路径>
   ```
3. 在 `~/.dsh/profiles/web/package.json` 的 `dsh.profile.bundles` 数组里加上包名
   `"@local/speaker-hail"`。
4. 重启 DSH（`patchReload: live` 的 profile 改 patch 可以热应用，但新 bundle / 新插件目录第一次装载都在启动时）。

装好后，`call_user` 和 `stop_hailing` 会出现在模型的工具列表里。

## 许可

Apache License 2.0，全文见 [`LICENSE`](./LICENSE)；署名、免责声明与第三方名称说明见 [`NOTICE`](./NOTICE)。
