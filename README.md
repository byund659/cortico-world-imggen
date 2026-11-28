# cortico-world-imggen / 生图工作室

给 Coopanion 的桌宠 Coo 加一条能力：**参考库 + 关键词 → 画图 → 直接把图发到 QQ**。

接口地址、模型名、密钥全在设置页里填，换服务商不用改代码。图片同时存在本地文件夹里。
参考库（人物/服饰/场景/道具）和关键词词表（情境/神态/动作/镜头/光线）都存在本机，带一个网页可以拖图管理。

> 思路移植自 [dsh-image-studio](https://github.com/aa1355721445-lgtm/dsh-image-studio)（本地参考库 + 关键词 + 发图策略），
> 但按 Cortico 的 World 契约重写：没有 DSH 的宿主 API，所以调度、发图、管理页面都是自己实现的。

## 0.5.0 新手上路（下载完怎么用）

1. **打开工作室界面**：启用扩展后，在宿主 **World 面板 / 设置页**点击 **「打开生图工作室」**（或双击数据目录下的 `打开生图工作室.url` 快捷方式）即可进入网页界面：
   - **☁️ 云端模式**：极简 3 页签（API 设置 + 测试连接、人设卡上传、简单试画与画廊）。
   - **🖥️ 本地 ComfyUI 模式**：完整工作台（Anima / Krea2 / MOSS 三架构、多 LoRA 叠加、UI 工作流拖入自动转 API、显存/队列实时监控与重绘）。
2. **懒得自己配？直接交给 DSH（桌宠）！**：可以直接把云端接口地址、API Key 或角色人设图发给桌宠，跟她说「帮我配好生图接口 / 把这张图存成人设卡」，她会自动调用工具帮你搞定。

## 0.4.1 更新

- **后端档案（profiles）**：把「后端 + 接口 + 模型 + key」存成一组，切换时整组生效。
  `imggen_comfy` 新增 `profiles` / `useProfile` / `saveProfile`；工作室页面状态栏多了「档案」下拉。
  云端和本地各自的接口、模型、工作流不再互相污染。
- **key 跟着档案走**：档案的 key 存在 `imggen-secret.json` 的 `profiles` 里，不进配置文件（避免配置文件被贴进群里带走 key）。
  优先级：档案 key > 配置里手填 > secret 全局 key > .env 变量。
- **网络错误说人话**：以前只有 `fetch failed`，现在会写明 ENOTFOUND（DNS）/ ECONNRESET（连接被重置）/ UND_ERR_CONNECT_TIMEOUT（超时）/ 证书问题等底层原因。
- 存档案不再自动激活（连续保存多个档案不会把当前档案顶掉）。

## 0.4.0 更新

- **双后端**：云端接口 / 本机 ComfyUI（8188）。工作室页面顶部一键切换，桌宠也能用 `imggen_comfy set backend=local|cloud` 自己切。
- **人物 LoRA + 工作流自由搭配**：模板里没有角色节点时自动注入；同一个画风/姿势工作流可以配任意角色 LoRA。
- **工作流模板下拉**：扫 `H:/AI/ComfyUI/workflows/*.json`，工作室页面和设置页都能选；配套 `导出API模板.cmd` 一键把 ComfyUI 界面工作流转成 API 模板。
- **后台出图**：本地出图先把工具交回去，画完推一条内部事件给 Coo（它会自己知道画好了），不卡对话。
- **本地纯提示词模式**（默认开）：走本地时 prompt 原样提交，不套中文分节、不用参考图；桌宠自己写完整英文 tag。
- **卡住自动重提**：显存抖动卡在 Model Initializing 时自动中断重跑。
- **上下文瘦身**：ENV_PROMPT 从 2836 字符压到 1720（-39%），工具参数说明同步收紧。
- 修：本地模式下不再要求 API Key；`imggen_comfy` 支持按文件名切换工作流。

## 工具一览（0.4.0）

`imggen_draw` / `imggen_send` / `imggen_list` / `imggen_library` / `imggen_jobs` / `imggen_comfy`


## 它做了什么

- **四个工具**
  - `imggen_draw` — 按描述出图。可选 `characters` / `outfits` / `scene` / `props` 指定库条目，`situation` / `expression` / `pose` / `shot` / `light` 填关键词，出图后直接发 QQ。
  - `imggen_library` — 查库、加条目、改设定、挪进回收站。对方发来一张图说「记住这个角色」时用它。
  - `imggen_send` — 把之前的图再发一次，不重新生成（不花钱）。
  - `imggen_list` — 看本地生成过哪些图。
- **参考库**：一个子文件夹 = 一个条目（`entry.json` + 参考图），散放的图片也算条目，名字取文件名。
- **关键词**：词表存在 `<数据目录>/imggen-presets.json`，第一次运行写入一套默认值，可在页面里改。
- **自动搭配**：没指定服饰时按「人物情境穿搭 > 情境默认 > 场景默认 > 人物默认」挑。
- **情境穿搭**：人物条目可写 outfitByContext（情境 → 服饰名，如 {睡前:睡衣}），工作室的「情境穿搭」输入框填 睡前=睡衣, 刚睡醒=睡衣 也行；imggen_library 的 dd / update 同样接受。
- **和「一桌菜」联动**：日程里的 outfit / scene / props / situation 与 imggen_draw 的参数同名，提示词里让她发图前先查 east_life_now，两边不需要互相调工具。
- **提示词纪律**：参考图编号并逐张说明「只取长相 / 只取服装设计」，默认要求「构图、姿势、表情按文字重画」，避免每张都照抄同一个姿势。
- **本地工作室页面**：`http://127.0.0.1:8788`（World 页有链接），素材库增删改、上传图、编辑词表、试生成、看生成记录。
- 图存到 `<数据目录>/imggen/<日期>/img-<时刻>-<哈希>.png`，目录可在设置页改。

## 为什么不复用 QQ 扩展的发图

Cortico 明确规定 **World 之间不能互相调用**（评审 #104）。而 `cortico-world-qq-final` 的图片库索引存在它自己的内存里，`[图片:文件名]` 只认索引里注册过的哈希名——外部往图片目录里写文件，它不会认，标记会被静默丢弃。

所以这个扩展自己连协议端的 OneBot HTTP 接口发图片消息。代价是它绕过了 QQ 扩展的「起草-确认」闸门：调用即发送。这一点在工具描述里写明了。

## 安装

**方式一：从 npm 装（推荐）**

在 `<部署>/data/extensions/package.json` 的 `dependencies` 里加一行：

```json
"cortico-world-imggen": "^0.3.0"
```

然后在 `data/extensions` 目录执行 `pnpm install`。

**方式二：本地目录（改代码时用）**

```bash
cd "<部署>/data/extensions"
# package.json 的 dependencies 里加一行
#   "cortico-world-imggen": "link:./cortico-world-imggen"
# 再把包目录放到 data/extensions/cortico-world-imggen
```

装好后：设置 → 高级模式 → 扩展页点「重启进程」→ World 总览里点「启用 World」。
配置在 **设置 → 生图工作室**，保存即生效，不用重挂。

## 配置

| 字段 | 说明 |
|---|---|
| 接口地址 | 也可以只填短名：`ark`（火山方舟）、`dashscope`（阿里百炼）、`siliconflow`、`openai`、`火山`/`方舟`/`百炼`，会自动展开成完整地址。填完整 URL 最准，例如硅基流动 `https://api.siliconflow.cn/v1/images/generations`、智谱 `https://open.bigmodel.cn/api/paas/v4/images/generations`、火山 `https://ark.cn-beijing.volces.com/api/v3/images/generations`、Gemini `https://generativelanguage.googleapis.com/v1beta`、65535 `https://api.65535.space/v1`。**只填到 `/v1`、`/api` 或裸域名也行**，会自动补 `/images/generations`；百炼业务空间（`*.maas.aliyuncs.com`）会自动补 `/compatible-mode/v1` |
| 出图尺寸 | 各家分隔符不同（OpenAI/火山用 `1024x1024`，百炼用 `1024*1024`）。**两种写法都可以填**，会按服务商自动转换 |
| 模型名 | 如 `Kwai-Kolors/Kolors`、`cogview-3-flash`、`qwen-image-3.0-pro`、`doubao-seedream-4-0-250828`、`gpt-image-1` |
| 请求体风格 | `auto` 猜：含 65535 → 异步任务；含 siliconflow / kolors → 硅基流动；含 generativelanguage / gemini → Gemini；其余 OpenAI。猜错手动指定 |
| 参考图发送方式 | `auto`：有 `/images/edits` 就 multipart 上传，没有就退回 JSON `image` 数组；硅基流动和 Gemini 直接走 JSON，65535 走 `input.image_urls`。接口完全不支持参考图（比如 Kolors）就选 `none` |
| 最多参考图张数 | 默认 6，0 = 不带参考图 |
| API Key | **不推荐填这里**：会明文写进 config.json，导出配置就泄露。优先用工作室页面的「设置 → 接口密钥」，或留空改填下面的变量名 |
| 参考库根目录 | 留空 = `<数据目录>/imggen-library`，下面四个子目录 |
| 默认发送目标 | `private:QQ号` 或 `group:群号` |
| 协议端地址 / Token | 默认 `http://127.0.0.1:3000`，Token 读 `.env` 的 `SNOWLUMA_HTTP_TOKEN` |
| 工作室端口 | 默认 8788，被占用自动往后试一个（最多 12 个） |

协议端 token 在 SnowLuma 的 `config/onebot_<QQ号>.json` 里，`networks.httpServers[0].accessToken`。

### Key 怎么存（三种，按推荐顺序）

1. **工作室页面的「设置 → 接口密钥」**（推荐）
   密码框输入，保存后只显示尾号（`ark…5e63`），写在数据目录的 `imggen-secret.json`，不进 config.json。
2. **部署 `.env` 里的变量**
   设置页「API Key 变量名」填变量名（默认 `IMGGEN_API_KEY`），key 本体留在 `.env`。
3. **直接填在设置页「API Key」**（不推荐）
   明文进 config.json，导出配置就会一起泄露。

优先级：配置里手填的 > 工作室页面存的 > `.env` 变量。

### 打开工作室页面

三个入口任选：

- World 页的「打开工作室页面」链接（World 没起来时显示为启动中）
- 数据目录里的 `打开生图工作室.url`，双击即可（由扩展启动工作室时自动写入）
- 直接访问 `http://127.0.0.1:8788`

## 参考库目录约定

```
imggen-library/
  characters/            人物
    小鱼/                  ← 一个子文件夹 = 一个条目
      entry.json          ← name / aliases / tags / desc / persona / expressions / defaultOutfit / cover
      front.png           ← 参考图，第一张（或 cover 指定的那张）当封面
    阿星.png              ← 散图也算一条，名字 = 文件名
  outfits/  scenes/  props/
  .trash/                删掉的条目挪到这里，不做硬删除
```

`desc`（外观描述）会进生图提示词；`persona`（人设）只给对话模型看，不发接口。
手工整理素材也友好：直接把文件夹丢进去，没有 `entry.json` 就用文件夹名当名字。

### 封面决定「像不像」，务必留意

参考图取的是**封面一张**。`entry.json` 里 `cover` 为空时会按文件名排序取第一张，而中文按拼音是 **背 < 侧 < 正** —— 也就是说一套「正面/侧面/背面」三视图里，**不填 cover 很可能拿背面图当参考**，背面没有脸，出来的图自然不像。

建议每套人物都显式写：

```json
{ "cover": "正面.png" }
```

### 别名撞车

多个条目可以共用别名（例如「大肥鱼」同时是八云涟、秋装八云涟、冬装八云涟的别名）。撞车时按**名字最短**的算，即基础角色。要指定具体装扮，传完整名字（`秋装八云涟`）。

## 关键词

| 分组 | 默认例子 | 说明 |
|---|---|---|
| 情境 situation | 在家休息、睡前、刚睡醒、工作学习、外出、做饭、雨天窗边、深夜 | 自带默认场景、默认服饰、光线、氛围描写 |
| 神态 expression | 开心、害羞、困倦、委屈、得意、惊讶、平静、生气、疑惑 | |
| 动作 pose | 抱膝坐、趴着、托腮、伸懒腰、回头、坐在地上、躺平、比耶 | |
| 镜头 shot | 自拍、近景、半身、全身、俯视、第一人称、侧脸特写 | |
| 光线 light | 午后暖阳、夜晚台灯、黄昏逆光、清晨柔光、阴天柔光、霓虹夜色、室内白光、烛光 | 不填用情境的默认光线 |

词表里没有的词也能填，会原样当描写用。

## 实际发出去的提示词

```
【画面】窝在床上刷手机，笑出声
【情境】在家休息：放松慵懒的居家氛围…
【神态】眼睛弯成月牙，嘴角明显上扬…
【动作】趴在床上，小腿翘起来轻轻晃
【镜头】手机自拍视角：一只手臂伸向镜头…
【光线氛围】午后温暖的阳光从窗户斜照进来…
【人物神态特点】小鱼：开心时尾巴会左右摇
【外观设定】小鱼——浅蓝长发，猫耳…
【搭配】服饰：居家针织服

【参考图说明（按上传顺序编号）】
图1：人物「小鱼」——只用来确定长相：脸型五官、发型发色…参考图里的姿势、表情、视角和背景都不要照搬。
图2：服饰「居家针织服」——只参考服装设计…
要求：画一张全新的画面。人物的长相、服装设计、场景风格按参考图，但构图、视角、景别、姿势、动作、表情一律按上面的文字重新安排。
```

## 工作室页面

World 页的「打开工作室页面」，或直接开 `http://127.0.0.1:8788`：

- **素材库**：四类切换，卡片点开改名字/别名/标签/描述/人设/默认服饰，拖图上传，删除进回收站。
- **关键词**：逐条改，加一条/删一条，保存后立刻影响出图。
- **试生成**：填画面、选关键词、勾人物服饰道具，直接出图，并把拼好的提示词摊开给你看。
- **生成记录**：最近 60 张。

只监听 `127.0.0.1`，读写范围限定在参考库目录和产物目录内；页面关掉不影响聊天出图。
`studioEnabled` 关掉后要重启 World 才会真的停掉服务。

## 常见问题

**说「图片传不过去」、只出纯文字图？**

看回执是哪种：

| 回执 | 原因 | 处理 |
|---|---|---|
| 没用参考图（纯文字生成） | 没选中任何条目 | 检查调用时传的名字是否和库里的 `name` / `aliases` 一致 |
| 参考图上传失败（HTTP 404…） | 该服务商没有 `/images/edits` | 把「参考图发送方式」改成 `json`（火山方舟、百炼、硅基流动都是 `json`） |

**报 400 说 size 不合法？**

不同服务商写法不同，现在会自动转换分隔符；仍报错通常是用了他家不支持的分辨率（火山方舟要 1280×1280 以上，百炼上限 2048×2048）。

**出图不像参考图？**

按顺序排查：`cover` 是不是正面图 → `desc` 够不够具体 → `maxRefs` 是不是只有 1 张（人物 + 场景至少 2 张）→ 提示词里有没有「保持参考图的长相不变」。

**工作室页面打不开？**

默认 8788，被占用会往后试 12 个，仍不行由系统分配。实际地址看日志里的「生图工作室页面已启动」。

## 隐私默认值

- `autoSend` 默认**关闭**：出图不会自动发 QQ，要显式调用发送工具
- `defaultTo` 默认**空白**：必须自己填 `private:QQ号` 或 `group:群号`
- 除了你自己配置的生图接口，图片不外传

## 自测

```bash
npm test            # 接口解析：b64 / url / siliconflow / gemini / edits multipart / JSON 参考图 / 65535 任务 / 报错
npm run test:library# 参考库：建改删、散图升级、别名、参考图排序、自动搭配、上限
npm run test:studio # 工作室接口：建/改/传图/存词表/试生成/删/越权拦截（真起 HTTP）
npm run smoke       # 装配：4 个工具、7 个提示词变量、20 个配置字段、库增删改查、工作室页面（真起 HTTP）
npm run verify      # 框架自带的 dry-mount 校验：构造、工具名冲突、配置路径、灯数、提示词变量一致性
npm run describe    # 重新生成 describe.json
```

真机验证（会真的发一张到 QQ）：

```bash
ONEBOT_TOKEN=<协议端 token> IMGGEN_KEY=<key> IMGGEN_REFS="D:\a.png;D:\b.png" npm run selftest
```

## 已知边界

- **默认不带服务商水印**：请求里固定发 `watermark: false`。火山的 Seedream 默认会盖「AI生成」，实测 1920×1080 一定出现、1024×1024 不一定；想要水印就在「额外请求参数」里写 `{"watermark": true}` 覆盖。
- 参考图只取每个条目的封面一张，`maxRefs` 控制总数；条目里多放的图暂不参与组合。
- 生成的图不进 Coo 的上下文（省 token），所以她看不见自己画成什么样。
- 65535 的任务超时后不会自动取回，需要重新生成（不会重复扣费那条路没做）。
- 工作室页面的「生成」只出图、不发 QQ。
- 接口不支持参考图时（比如 Kolors），要么把「参考图发送方式」改成 `none`，要么换支持图生图的模型。

## 更新日志

### 0.3.5

- 工作室尺寸按钮标出**价格倍率**（相对 1024×1024）：火山这类接口按输出 token 计费，token ≈ 像素数 ÷ 256，所以倍率就等于相对价格。实测 1024² = 4,096 tok、2560×1440 = 14,400 tok（3.5×）。
- 尺寸预设新增「小横屏 1280×720」（0.88×，比方图还便宜）。

### 0.3.4

- 工作室生成页体验：
  - 常用尺寸一键选（方图 / 头像 / 横屏 / 大横屏 / 手机壁纸 / 21:9）
  - 生成时显示已用秒数，可随时取消
  - 出图后可「再画一张」「存进参考库」「下载」「复制路径」
  - 表单参数存在浏览器本地，刷新/重开页面还在
  - Ctrl+Enter（macOS 为 Cmd+Enter）直接生成
- 上下文开销：新增「库清单详细度」配置（full / alias / name），默认只列「名字+别名」，库变大时不再线性撑大前缀；`imggen_draw` 与 `imggen_library` 的参数说明去重压缩。本机实测固定开销 2,494 → 2,052 tok（约 -18%）。
- 修复：`normalizeConfig` 漏拷贝 `libraryDetail`，导致三档切换无效（永远按 alias 渲染）。
- 兼容性：工具名、参数名、返回结构均未破坏，只做新增与说明压缩。

### 0.3.3

- 新增 `outfitByContext`（情境穿搭）的写入：`imggen_library` 的 `add` / `update`、工作室页面的「情境穿搭」输入框、`/api/library/add` 与 `/api/library/update` 三个入口都能配，落盘为标准 `entry.json` 字段。
- `imggen_library` 的 `list` 与 `get` 开始带出「默认服饰」「情境穿搭」；没配就不输出，输出体积不变。
- 环境提示词新增与「一桌菜」（cortico-world-feast）的联动：让她发图前先查 `feast_life_now`，穿着与场景按日程写。
- 修复：工作室页面编辑条目时「情境穿搭」不回显。

### 0.3.2

- 请求体固定发 watermark: false，去掉火山 Seedream 默认盖的「AI生成」水印。
- 新增工作室「设置」页，API Key 保存到本机 imggen-secret.json，页面只显示尾号。
- 接口地址支持短名（rk / dashscope / siliconflow / openai），尺寸分隔符按服务商自动转换。
- 参考图缓存、429/5xx 自动重试、工作室端口兜底。

### 0.3.0

- 首个公开版本。
