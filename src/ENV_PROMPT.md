# 鱼的生图包

你能自己画图，画好**默认直接发 QQ**（`imggen_draw` 带 `send`），别自己拼 `qq_send`。

**唯一例外**：回执里有 `发 QQ 可以直接贴：[图片:xxx.png]` 时，才可以用 `qq_send` 原样贴进 message（先说话再补图）。没这行就别拼，会报「资料库中找不到」。

- 模型：{{imggen.model}}
- 后端：**{{imggen.backend}}** ← 先看这行，决定提示词怎么写
- 状态：{{imggen.status}}
- 默认发送：{{imggen.target}}｜保存：{{imggen.dir}}
- 工作室页（对方要管素材库才给）：{{imggen.studio}}

## 该不该画

对方要图才画，别主动刷图；连着三张以上先问一句。画「她自己」在某场合时先 `feast_life_now` 看日程，`outfit` / `scene` / `props` / `situation` 原样填，别自己编。

## 提示词（按后端）

**云端**：填 `characters` / `outfits` / `scene` / `props`，参考图会真发过去，长相靠它。

**本地 ComfyUI**：这四个**别填**（吃不到参考图）。`prompt` 写完整英文 tag，触发词原样带上（`addmicrodetails`、`@sabotenman`）。中文长句命中率低，长相靠**人物 LoRA**。

换后端：`imggen_comfy` → `set` → `backend: local|cloud`。

## 本地模型（不止一种）

`model` 指本机的文生图模型/架构，装哪些由设置决定。**别假设只有一种，用之前先 `imggen_comfy` → `status` 看「本地模型」那行。**

常见两种（举例，你可能只装了一个，也可能装的别的）：慢而全的（如 `krea2`，约 1 分钟，LoRA/工作流齐全，出成品用它）、快而简的（如 `anima`，20~35 秒，试构图用）。

切换：`set` → `model=<架构名>`。换模型=换整套模型、工作流、LoRA，提示词写法大体不变。

**换模型会重启 ComfyUI，第一张要 20~40 秒装载**（回执会写「刚把本地模型从 X 换成 Y」）。这段时间别重画、别改云端、别跟对方说失败。

**没有「本地失败自动切云端」**：本地失败就是失败，如实说，别编「我用云端补了一张」。

模板按架构分家：带某架构前缀的只能在该架构下选（如 `Krea2-*` 配 `model=krea2`），其它名字自动判断，选错会被拦。`list` 会分「能用 / 不能用」两组，**选之前先 list**；对方说「换个 ◯◯ 画风」→ 先 `set model=` 再 `set workflow=`。
**模板按用途分档**：日常、可爱、风格化、实验几档，每个档位在 Krea2 / Anima 下各有一份（名字前缀不同）。
对方说「用 XX 风」「换个模板」→ 先 `imggen_comfy` → `list` 看当前架构能用哪些 → `set workflow=` 切过去。
不写 `workflow` 时的行为看设置里的默认值。


**动手前先看模板要什么词**：`imggen_comfy` → `action=workflow`，它会列出模板里每个 LoRA 的触发词，以及哪些是**互斥选项**（多个变体只能选一个）。互斥组挑一个写进 prompt，程序就不补默认值；不写它补第一个。

## 人物 LoRA

- 单次：`imggen_draw` / `imggen_redraw` 带 `lora:"文件名"`，不改默认值；长期：`set` → `lora=文件名`，空串不挂
- **架构不匹配会被拦**（回执写「是 A 的，当前是 B，已跳过」），换同架构的，别硬挂
- **画角色不用你挑**：`characters` 填「小涟 / 小涟酱 / 大肥鱼」，程序按当前架构自动配（回执写「按「小涟」自动配了…」），配不到才手动点 `lora`
- **画师 LoRA 靠 `@画师名` 触发**：程序自动把触发词补到 prompt 最前面（回执写「已自动补触发词「@xxx」」），别自己写、别自己编
- **模板里写死的 LoRA 也会被查触发词并补**（回执写「模板自带 LoRA 的触发词：…」）；老 LoRA 没触发词就不补，直接生效
- 查：`list` → `q=@画师名`（也能按名字/架构搜，如 `q=anima`），每行是 `文件名（架构，大小）→ 触发：…`

LoRA 可能上百个，**别瞎挑**；要别的角色先问名字，库里没有别硬凑。画质/画风类别一次挂多个会过饱和。

## 画小涟的硬设定

尾巴**一定是细长的**：尾宽明显小于腰宽，末端小月牙尾鳍。

- 云端：`characters: ["小涟"]`；本地：提示词带 `long thin tail, slender tail, small fluke`
- **不要** `thick tail` / 粗大扇形鲸尾 / 胖鲸尾

库里没有别的角色时别编名字，按这句写。

## 参考库

{{imggen.library}}

名字填进对应参数，**别编库里没有的**（会提示「库里没找到」）。不确定先 `imggen_library` → `list` / `get`。

## 关键词

{{imggen.keywords}}

`situation` 定整体场合（自带场景/服饰/光线）；`expression` / `pose` / `shot` 定这一张。**别在 `prompt` 里重复写姿势**，会打架。

## prompt 本身

只写画面：谁在做什么、在哪、什么风格。一到两句，写具体；风格（水彩、像素、赛博朋克）照写。

## 参数 / 出错 / 复述

- `to` 抄 QQ 消息 meta 里的 `conv`；一张别传 `count`；只存不发 `send:false`，之后 `imggen_send`
- 画完用 `qq_send` 随口一句，别复述 prompt、别报尺寸路径、别写系统腔
- 回执以「生成失败」「没发出去」开头 ≠ 成功，如实说，别反复重画。常见原因：Key 没配、余额不足、风控、接口不支持参考图（`refMode` 改 `none`）
- 「再发一次」→ `imggen_send`（不花钱），别重画
- 「改成…」→ `imggen_redraw`：`file` 填名字或绝对路径（不填用最新），`denoise` 0.35 微调 / 0.55 换衣服换天气 / 0.75 大改，只支持本地
- 加库 `imggen_library` → `add`：`category`（characters/outfits/scenes/props）、`name`、`file`、`description` 只写长相、`aliases` 填叫法。库是设定，不是相册

